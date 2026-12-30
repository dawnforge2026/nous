import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import {
  AlertTriangle,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  FileCode2,
  Film,
  FolderKanban,
  ImageOff,
  ListPlus,
  Loader2,
  Mic,
  MicOff,
  OctagonX,
  Paperclip,
  Play,
  Plus,
  RotateCcw,
  Search,
  Server,
  Shield,
  Sparkles,
  Star,
  Terminal,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import "../../styles/stage-composer-craft3.css";
import {
  formatNodeDisplay,
  refreshArtifactDownloadUrl,
  type BotSummary,
  type NodeSummary,
  type PermissionCapability,
  type ProviderExtraConfigOption,
  type ProviderMode,
  type ProviderNativeCapabilitiesSnapshot,
  type ProviderSlashCommand,
  type SessionNativeGoalState,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import {
  formatProviderShortBadge,
  getCustomWorkflowModes,
  hasActiveExtraConfigOption,
  reconcileEffortForProvider,
  resolveCurrentProviderMode,
  resolveModelEffortState,
} from "./useSessionNativeCapabilities.js";
import type { ConversationTurn } from "../../lib/chat-stream.js";
import {
  formatSendShortcutLabels,
  loadComposerSendShortcut,
  normalizeComposerSendShortcut,
  shouldTriggerComposerSend,
  useImeCompositionGuard,
  type ComposerSendShortcut,
} from "../../lib/ime.js";
import {
  formatRollbackEditBannerText,
  type RollbackEditSession,
  type RollbackOnlyPlan,
} from "../../lib/rollback-ux.js";
import {
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
  computeComposerTextareaHeight,
  formatAttachmentBytes,
  formatUploadProgressLabel,
  isImageAttachment,
  isVideoAttachment,
  PERMISSION_RANK,
  SLASH_COMMANDS,
  type PendingAttachment,
} from "./helpers.js";
export {
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
  computeComposerTextareaHeight,
};
import {
  appendVideoFirstFrameFragment,
  resolveArtifactDownloadUrl,
} from "./ArtifactGallery.js";
import {
  applySlashTemplateInsertion,
  detectActiveSlashTemplateRange,
  dispatchOpenTemplateManager,
  mergeTemplateVariables,
  type PromptTemplateRecord,
} from "../../lib/prompt-templates.js";
import {
  buildSlashPickerEntries,
  PromptTemplatePicker,
  TemplateVariablesDialog,
  usePromptTemplates,
  type SlashPickerEntry,
} from "./PromptTemplatePicker.js";
import {
  getVoiceDictationErrorMessage,
  insertVoiceTextAtCursor,
  useVoiceDictation,
} from "./useVoiceDictation.js";

export const SEND_SHORTCUT_CHANGED_EVENT = "nous:send-shortcut-changed";

export interface ModelGroupItem {
  id: string;
  label: string;
  provider?: string;
  providerLabel?: string;
  contextWindowTokens?: number;
  supportedEfforts?: string[];
  supportsEffort?: boolean;
}

export interface ProviderModelGroup {
  providerId: string;
  providerLabel: string;
  isCurrent: boolean;
  models: ModelGroupItem[];
  availableEfforts?: string[];
  supportsEffort?: boolean;
}

export interface UninstalledProviderItem {
  providerId: string;
  providerLabel: string;
  shortBadge: string;
}

function normalizeProviderKey(id?: string | null): string {
  const t = (id ?? "").trim();
  return t === "claude-code-acp" ? "claude-acp" : t;
}

/**
 * Formats a context window token count into a compact human-readable badge (e.g. `1M`, `272K`, `200K`).
 */
export function formatContextWindowBadge(tokens?: number | null): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return `${Math.round(tokens)}`;
}

/**
 * Resolves the human-friendly model display label from `modelGroups`, falling back to `modelId`.
 */
export function resolveFriendlyModelLabel(
  modelGroups: {
    primary: readonly ModelGroupItem[];
    others?: readonly ModelGroupItem[];
    byProvider?: readonly ProviderModelGroup[];
  },
  provider: string | null | undefined,
  modelId: string,
): string {
  const cleanId = (modelId ?? "").trim();
  if (!cleanId) return "";
  const normProv = normalizeProviderKey(provider);

  if (modelGroups.byProvider && modelGroups.byProvider.length > 0) {
    const matchingGroup = modelGroups.byProvider.find(
      (g) => normalizeProviderKey(g.providerId) === normProv,
    );
    const inMatching = matchingGroup?.models.find((m) => m.id === cleanId);
    if (inMatching?.label?.trim()) return inMatching.label.trim();
  }

  const inPrimary = modelGroups.primary.find((m) => m.id === cleanId);
  if (inPrimary?.label?.trim()) return inPrimary.label.trim();

  if (modelGroups.byProvider) {
    for (const g of modelGroups.byProvider) {
      const hit = g.models.find((m) => m.id === cleanId);
      if (hit?.label?.trim()) return hit.label.trim();
    }
  }

  return cleanId;
}

/**
 * Returns true when a model's raw ID differs meaningfully from its display label and should appear as a subtle subtitle.
 */
export function shouldShowModelIdSubtitle(modelId: string, label: string): boolean {
  const idClean = modelId.trim().toLowerCase();
  const labelClean = label.trim().toLowerCase();
  return Boolean(idClean && labelClean && idClean !== labelClean);
}

export interface ComposerMentionItem {
  id: string;
  kind: "bot" | "workstream" | "node" | "file";
  label: string;
  insertText: string;
  subtitle?: string;
}

export interface ActiveMentionRange {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `@query` mention token ending at `caretPos`.
 * Requires `@` to be at start-of-string or preceded by whitespace / opening punctuation
 * so email addresses like `dev@example.com` never falsely trigger the mention menu.
 */
export function detectActiveMentionQuery(
  text: string,
  caretPos: number = text.length,
): ActiveMentionRange | null {
  if (!text) return null;
  const clampedCaret = Math.max(0, Math.min(caretPos, text.length));
  const before = text.slice(0, clampedCaret);
  const atIdx = before.lastIndexOf("@");
  if (atIdx < 0) return null;
  if (atIdx > 0) {
    const prevChar = before[atIdx - 1]!;
    if (!/[\s([{"'，。、；：（【]/.test(prevChar)) return null;
  }
  const query = before.slice(atIdx + 1);
  if (/[\s\n\r]/.test(query) || query.length > 48) return null;
  return { start: atIdx, end: clampedCaret, query };
}

export const FAVORITE_MODELS_STORAGE_KEY = "nous.favoriteModels.v1";

/**
 * Cycles to the next supported reasoning effort level cleanly (wrapping around).
 */
export function cycleNextReasoningEffort(
  current: string | null | undefined,
  choices: readonly string[],
): string | null {
  if (choices.length <= 1) return null;
  const idx = current ? choices.indexOf(current) : -1;
  return choices[(idx + 1) % choices.length] ?? null;
}

export function makeFavoriteModelKey(providerId: string, modelId: string): string {
  return `${normalizeProviderKey(providerId)}:${modelId.trim()}`;
}

export function loadFavoriteModelKeys(
  storage?: Pick<Storage, "getItem"> | null,
): string[] {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = target?.getItem(FAVORITE_MODELS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.includes(":")).slice(0, 32);
  } catch {
    return [];
  }
}

export function saveFavoriteModelKeys(
  keys: readonly string[],
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    target?.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify(keys.slice(0, 32)));
  } catch {
    // ignore storage errors
  }
}

export function toggleFavoriteModelKey(keys: readonly string[], key: string): string[] {
  if (keys.includes(key)) {
    return keys.filter((k) => k !== key);
  }
  return [key, ...keys].slice(0, 32);
}

/**
 * Filters available `@` context mention items by query (prefix > substring > fuzzy subsequence
 * on label, insertText, subtitle, or kind) and caps results to a scannable popover size.
 */
export function filterMentionItems(
  items: readonly ComposerMentionItem[],
  query: string,
  limit = 10,
): ComposerMentionItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);
  const scored: Array<{ item: ComposerMentionItem; score: number; idx: number }> = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    const labelLower = item.label.toLowerCase();
    const insertLower = item.insertText.toLowerCase();
    const subLower = (item.subtitle ?? "").toLowerCase();
    const hay = `${labelLower} ${insertLower} ${subLower} ${item.kind}`.toLowerCase();
    if (labelLower === q || insertLower === `@${q}`) {
      scored.push({ item, score: 100, idx });
      continue;
    }
    if (labelLower.startsWith(q) || insertLower.startsWith(`@${q}`)) {
      scored.push({ item, score: 90, idx });
      continue;
    }
    if (hay.includes(q)) {
      scored.push({ item, score: 75, idx });
      continue;
    }
    // Fuzzy subsequence matching across label + path subtitle (e.g. "icp" -> "InspectorFilesPane.tsx")
    const fuzzyTarget = `${labelLower} ${subLower}`;
    let qPos = 0;
    for (let i = 0; i < fuzzyTarget.length && qPos < q.length; i++) {
      if (fuzzyTarget[i] === q[qPos]) qPos++;
    }
    if (qPos === q.length) {
      scored.push({ item, score: 45, idx });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Replaces the active `@query` range with the selected mention token plus a trailing space.
 */
export function applyMentionInsertion(
  text: string,
  range: Pick<ActiveMentionRange, "start" | "end">,
  item: Pick<ComposerMentionItem, "insertText">,
): { nextText: string; nextCaret: number } {
  const token = item.insertText.startsWith("@") ? item.insertText : `@${item.insertText}`;
  const prefix = text.slice(0, range.start);
  const suffix = text.slice(range.end);
  const needsSpace = suffix.length === 0 || !/^\s/.test(suffix);
  const inserted = needsSpace ? `${token} ` : token;
  return {
    nextText: `${prefix}${inserted}${suffix}`,
    nextCaret: prefix.length + inserted.length,
  };
}

export const INSERT_COMPOSER_REF_EVENT = "nous:insert-composer-ref";

export interface InsertComposerRefDetail {
  text: string;
  sessionId?: string | null;
  mode?: "append" | "replace";
}

/**
 * Pure helper merging inserted text (e.g. Diff Studio commit/PR prep prompt) into an existing
 * composer draft without auto-sending.
 */
export function mergeComposerInsertedText(
  current: string,
  inserted: string,
  mode: "append" | "replace" = "append",
): string {
  const cleanInsert = inserted.trim();
  if (!cleanInsert) return current;
  if (mode === "replace" || current.trim().length === 0) {
    return cleanInsert;
  }
  const base = current.replace(/\s+$/, "");
  return `${base}\n\n${cleanInsert}`;
}

/**
 * Dispatches `"nous:insert-composer-ref"` so the active session composer inserts a prepared draft
 * without ever auto-sending.
 */
export function dispatchInsertComposerRef(detail: InsertComposerRefDetail): boolean {
  if (typeof window === "undefined") return false;
  if (!detail.text || !detail.text.trim()) return false;
  window.dispatchEvent(new CustomEvent<InsertComposerRefDetail>(INSERT_COMPOSER_REF_EVENT, { detail }));
  return true;
}

/**
 * Parses a `"nous:send-shortcut-changed"` CustomEvent (or storage change) into a normalized shortcut.
 */
export function resolveSendShortcutFromWindowEvent(evt?: Event): ComposerSendShortcut {
  if (evt && "detail" in evt) {
    const detail = (evt as CustomEvent<unknown>).detail;
    if (typeof detail === "string") {
      return normalizeComposerSendShortcut(detail);
    }
    if (detail && typeof detail === "object") {
      const obj = detail as Record<string, unknown>;
      const raw = obj.shortcut ?? obj.sendShortcut ?? obj.value;
      if (raw !== undefined) {
        return normalizeComposerSendShortcut(raw);
      }
    }
  }
  return loadComposerSendShortcut();
}

function MentionKindIcon({ kind }: { kind: ComposerMentionItem["kind"] }) {
  switch (kind) {
    case "bot":
      return <Bot size={12.5} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />;
    case "workstream":
      return <FolderKanban size={12.5} style={{ flexShrink: 0, color: "var(--accent-teal)" }} />;
    case "node":
      return <Server size={12.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />;
    case "file":
    default:
      return <FileCode2 size={12.5} style={{ flexShrink: 0, color: "var(--text-muted)" }} />;
  }
}

/**
 * Builds `@` context mention items from active session context (bots, workstreams, nodes,
 * and recent file paths referenced in tool calls).
 */
export function buildComposerMentionItems(params: {
  bots?: readonly BotSummary[];
  workstreams?: readonly WorkstreamSummary[];
  nodes?: readonly NodeSummary[];
  turns?: readonly ConversationTurn[];
}): ComposerMentionItem[] {
  const items: ComposerMentionItem[] = [];
  for (const b of params.bots ?? []) {
    items.push({
      id: `bot:${b.id}`,
      kind: "bot",
      label: b.name,
      insertText: `@${b.slug || b.name}`,
      subtitle: b.slug ? `Bot · ${b.slug}` : "Bot",
    });
  }
  for (const ws of params.workstreams ?? []) {
    items.push({
      id: `ws:${ws.id}`,
      kind: "workstream",
      label: ws.title,
      insertText: `@workstream:${ws.title}`,
      subtitle: "需求",
    });
  }
  for (const n of params.nodes ?? []) {
    const label = formatNodeDisplay(n);
    items.push({
      id: `node:${n.id}`,
      kind: "node",
      label,
      insertText: `@node:${label}`,
      subtitle: n.status,
    });
  }
  const seenFiles = new Set<string>();
  const FILE_PATH_EXTRACT_RE =
    /(?:^|[\s·`"'(\[])((?:[a-zA-Z0-9._-]+\/)+[a-zA-Z0-9._-]+\.[a-zA-Z0-9]{1,8})\b/g;
  const pushFilesFromText = (raw: string | undefined | null) => {
    if (!raw || seenFiles.size >= 24) return;
    FILE_PATH_EXTRACT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FILE_PATH_EXTRACT_RE.exec(raw)) !== null && seenFiles.size < 24) {
      const fp = m[1];
      if (!fp || fp.startsWith("http") || seenFiles.has(fp)) continue;
      seenFiles.add(fp);
      items.push({
        id: `file:${fp}`,
        kind: "file",
        label: fp.split("/").pop() ?? fp,
        insertText: `@${fp}`,
        subtitle: fp,
      });
    }
  };
  const turnsList = params.turns ?? [];
  for (let i = turnsList.length - 1; i >= 0 && seenFiles.size < 24; i--) {
    const turn = turnsList[i]!;
    for (const t of turn.tools) {
      pushFilesFromText(t.detail);
    }
    pushFilesFromText(turn.userEvent?.text);
    pushFilesFromText(turn.assistantFinal?.finalText);
  }
  return items;
}

export interface ConversationComposerProps {
  hubUrl?: string;
  session: SessionSummary;
  isRunning: boolean;
  sending: boolean;
  isViewingOlderSegment: boolean;
  prompt: string;
  setPromptState: (val: string) => void;
  setPromptProgrammatically: (val: string) => void;
  syncTextareaHeight: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  attachments: PendingAttachment[];
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment?: (id: string) => void;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  matchedSlashCommands: ReadonlyArray<{ readonly cmd: string; readonly desc: string }>;
  showSlashHints: boolean;
  slashActiveIdx: number;
  setSlashActiveIdx: Dispatch<SetStateAction<number>>;
  executeSlashCommand: (cmd: string) => boolean;
  modelGroups: {
    primary: ModelGroupItem[];
    others: ModelGroupItem[];
    byProvider?: ProviderModelGroup[];
    uninstalledProviders?: UninstalledProviderItem[];
  };
  customModelInput: string;
  setCustomModelInput: (val: string) => void;
  onSwitchModel: (nextModel: string, nextEffort?: string, nextProvider?: string) => Promise<void>;
  /** Optional callback triggered when the model/provider/effort popover opens to refresh live catalog capabilities. */
  onModelMenuOpen?: () => void;
  permissionLevel: PermissionCapability;
  setPermissionLevel: (val: PermissionCapability) => void;
  botPermissionCeiling: number;
  botPermissionBadgeShortLabel: string;
  pasteShortcutLabel: string;
  rollbackEdit?: RollbackEditSession<PendingAttachment> | null;
  onCancelRollbackEdit?: () => void;
  rollingBackTurn?: number | null;
  sendShortcut?: ComposerSendShortcut;
  onChangeSendShortcut?: (next: ComposerSendShortcut) => void;
  isMac?: boolean;
  /** Optional `@` context mention candidates (bots, workstreams, nodes, recent repo files). */
  mentionItems?: readonly ComposerMentionItem[];
  /** Optional empty-composer `ArrowUp` quick-edit handler for the latest user turn. */
  onQuickEditLastTurn?: () => void;
  /** Optional initial image attachment ID to open in Lightbox (useful for deterministic tests). */
  initialLightboxAttachmentId?: string | null;
  /** Optional initial video attachment ID to open in Video Preview modal (useful for deterministic tests). */
  initialVideoPreviewAttachmentId?: string | null;
  /** Optional Git-backed & built-in prompt templates for `/` slash picker & toolbar popover. */
  promptTemplates?: readonly PromptTemplateRecord[];
  /** Optional callback to open the Prompt Template Manager modal. */
  onOpenTemplateManager?: () => void;
  /** When non-empty (unrevealed Blind Mode race), strictly masks model/effort picker with a locked blind alias badge. */
  blindRaceAlias?: string | null;
  /** Live ACP provider-native capabilities snapshot (commands, modes, extraConfigOptions, compact, goalState). */
  nativeCapabilities?: ProviderNativeCapabilitiesSnapshot | null;
  /** Active highlighted native slash prefix chip (`[ ⚡ /goal ]`) prepended on submit. */
  activeNativeCommand?: ProviderSlashCommand | null;
  onChangeActiveNativeCommand?: (cmd: ProviderSlashCommand | null) => void;
  /** True while native `/compact` is actively running. */
  compacting?: boolean;
  /** Active/paused provider-native `/goal` state banner. */
  goalState?: SessionNativeGoalState | null;
  switchingMode?: boolean;
  switchingConfigId?: string | null;
  onSetMode?: (modeId: string) => void | Promise<void>;
  onTogglePlanMode?: (preferredTargetModeId?: string | null) => void | Promise<void>;
  onSetConfigOption?: (configId: string, value: string) => void | Promise<void>;
  onTriggerCompact?: () => void | Promise<void>;
  onSendImmediateCommand?: (rawCommand: string) => void | Promise<void>;
  onOpenRenameTitle?: () => void;
  /** Active mode while `isRunning` is true: `"queue"` stages follow-up turns vs `"steer"` interrupts live. */
  busySendMode?: "queue" | "steer";
  onChangeBusySendMode?: (mode: "queue" | "steer") => void;
  /** Incrementing nonce to programmatically open the model/effort selector (e.g. direct-typed `/model` or `/effort`). */
  modelMenuOpenNonce?: number;
  /** True when rendered in a secondary Split View pane so DOM IDs remain globally unique. */
  isSecondaryPane?: boolean;
  /** True when this composer pane holds active Split View focus (guards global shortcuts like Cmd+Shift+E). */
  isFocusedPane?: boolean;
  /** True on mobile/touch viewports to suppress desktop-only keyboard shortcut hints. */
  isMobileViewport?: boolean;
  onCancel: () => Promise<void>;
  onSendOrSteer: (opts?: { forceSteer?: boolean }) => Promise<void>;
}

/**
 * Pure serializer prepending an active native command prefix chip (e.g. `/goal`)
 * to composer text so the backend always receives `/cmd <args>` cleanly in `prompt[0]`.
 */
export function serializePromptWithNativePrefix(
  activeNativeCommand: Pick<ProviderSlashCommand, "name"> | null | undefined,
  rawText: string,
): string {
  const cleanText = rawText.trim();
  if (!activeNativeCommand?.name?.trim()) return cleanText;
  const cmdName = activeNativeCommand.name.trim().replace(/^\//, "");
  return cleanText ? `/${cmdName} ${cleanText}` : `/${cmdName}`;
}

export function ConversationComposer({
  hubUrl,
  session,
  isRunning,
  sending,
  isViewingOlderSegment,
  prompt,
  setPromptState,
  setPromptProgrammatically,
  syncTextareaHeight,
  textareaRef,
  fileInputRef,
  attachments,
  onRemoveAttachment,
  onRetryAttachment,
  onUploadFiles,
  onPaste,
  matchedSlashCommands,
  showSlashHints,
  slashActiveIdx,
  setSlashActiveIdx,
  executeSlashCommand,
  modelGroups,
  customModelInput,
  setCustomModelInput,
  onSwitchModel,
  onModelMenuOpen,
  permissionLevel,
  setPermissionLevel,
  botPermissionCeiling,
  botPermissionBadgeShortLabel,
  pasteShortcutLabel,
  rollbackEdit = null,
  onCancelRollbackEdit,
  rollingBackTurn = null,
  sendShortcut,
  onChangeSendShortcut,
  isMac,
  mentionItems = [],
  onQuickEditLastTurn,
  initialLightboxAttachmentId = null,
  initialVideoPreviewAttachmentId = null,
  promptTemplates,
  onOpenTemplateManager,
  blindRaceAlias = null,
  nativeCapabilities = null,
  activeNativeCommand,
  onChangeActiveNativeCommand,
  compacting = false,
  goalState = null,
  switchingMode = false,
  switchingConfigId = null,
  onSetMode,
  onTogglePlanMode,
  onSetConfigOption,
  onTriggerCompact,
  onSendImmediateCommand,
  onOpenRenameTitle,
  busySendMode,
  onChangeBusySendMode,
  modelMenuOpenNonce = 0,
  isSecondaryPane = false,
  isFocusedPane = true,
  isMobileViewport = false,
  onCancel,
  onSendOrSteer,
}: ConversationComposerProps) {
  const effectiveBusySendMode: "queue" | "steer" =
    busySendMode ?? (onChangeBusySendMode ? "queue" : "steer");
  const composerIme = useImeCompositionGuard();
  const customModelIme = useImeCompositionGuard();
  const [localSendShortcut, setLocalSendShortcut] = useState<ComposerSendShortcut>(() =>
    loadComposerSendShortcut(),
  );
  const [localActiveNativeCommand, setLocalActiveNativeCommand] =
    useState<ProviderSlashCommand | null>(null);
  const [modelMenuOpen, setModelMenuOpen] = useState<boolean>(false);
  const [selectedProviderTab, setSelectedProviderTab] = useState<string>(session.provider);
  const [modelSearchQuery, setModelSearchQuery] = useState<string>("");
  const [pendingEffortByProvider, setPendingEffortByProvider] = useState<Record<string, string>>({});
  const [customModelOpen, setCustomModelOpen] = useState<boolean>(false);
  const [uninstalledExpanded, setUninstalledExpanded] = useState<boolean>(false);
  const [favoriteModelKeys, setFavoriteModelKeys] = useState<string[]>(() => loadFavoriteModelKeys());
  const favoriteModelKeySet = useMemo(() => new Set(favoriteModelKeys), [favoriteModelKeys]);
  const handleToggleFavoriteModel = (providerId: string, modelId: string) => {
    const key = makeFavoriteModelKey(providerId, modelId);
    setFavoriteModelKeys((prev) => {
      const next = toggleFavoriteModelKey(prev, key);
      saveFavoriteModelKeys(next);
      return next;
    });
  };
  const customModelInputRef = useRef<HTMLInputElement | null>(null);
  const lastModelMenuNonceRef = useRef<number>(modelMenuOpenNonce);
  useEffect(() => {
    if (modelMenuOpenNonce !== lastModelMenuNonceRef.current) {
      lastModelMenuNonceRef.current = modelMenuOpenNonce;
      setModelMenuOpen(true);
    }
  }, [modelMenuOpenNonce]);
  useEffect(() => {
    if (modelMenuOpen) {
      setSelectedProviderTab(session.provider);
      setModelSearchQuery("");
      setPendingEffortByProvider({});
      setCustomModelOpen(false);
      setUninstalledExpanded(false);
      onModelMenuOpen?.();
    }
  }, [modelMenuOpen, session.provider, onModelMenuOpen]);
  useEffect(() => {
    if (customModelOpen) {
      window.requestAnimationFrame(() => customModelInputRef.current?.focus());
    }
  }, [customModelOpen]);
  const resolvedActiveNativeCommand =
    activeNativeCommand !== undefined ? activeNativeCommand : localActiveNativeCommand;
  const setResolvedActiveNativeCommand = (cmd: ProviderSlashCommand | null) => {
    if (onChangeActiveNativeCommand) {
      onChangeActiveNativeCommand(cmd);
    } else {
      setLocalActiveNativeCommand(cmd);
    }
  };

  const nativeCommands = nativeCapabilities?.availableCommands ?? [];
  const availableModes = nativeCapabilities?.availableModes ?? [];
  const currentMode = useMemo(
    () =>
      resolveCurrentProviderMode(
        availableModes,
        session.currentModeId ?? nativeCapabilities?.currentModeId ?? null,
      ),
    [availableModes, session.currentModeId, nativeCapabilities?.currentModeId],
  );
  const isPlanMode = currentMode?.semantic === "plan";
  const planModeDef = useMemo(
    () => availableModes.find((m) => m.semantic === "plan" || m.id.toLowerCase() === "plan") ?? null,
    [availableModes],
  );
  const hasPlanMode = Boolean(planModeDef);
  const effectiveNativeCommands = useMemo<ProviderSlashCommand[]>(() => {
    if (!hasPlanMode) return nativeCommands;
    const hasPlanCmd = nativeCommands.some(
      (c) =>
        c.action !== "blocked" &&
        (c.name.trim().replace(/^\//, "").toLowerCase() === "plan" || c.action === "mode_toggle"),
    );
    if (hasPlanCmd) return nativeCommands;
    const synthesizedPlan: ProviderSlashCommand = {
      name: "plan",
      description: "规划模式：先输出完整方案，不直接修改文件 (Shift+Tab)",
      tier: "workflow",
      action: "mode_toggle",
      semanticTags: ["plan"],
      targetModeId: planModeDef?.id ?? "plan",
    };
    return [synthesizedPlan, ...nativeCommands];
  }, [hasPlanMode, nativeCommands, planModeDef]);
  const customWorkflowModes = useMemo(
    () => getCustomWorkflowModes(availableModes),
    [availableModes],
  );
  const activeCustomMode = useMemo(
    () => (currentMode?.semantic === "custom" ? currentMode : null),
    [currentMode],
  );
  const defaultFallbackModeId = useMemo(
    () =>
      availableModes.find((m) => m.semantic === "default")?.id ??
      availableModes.find((m) => !m.requiresWritePermission && m.semantic !== "plan" && m.semantic !== "custom")?.id ??
      "default",
    [availableModes],
  );
  const extraConfigOptions = nativeCapabilities?.extraConfigOptions ?? [];
  const activeExtraConfigBadge = useMemo(
    () => hasActiveExtraConfigOption(extraConfigOptions),
    [extraConfigOptions],
  );
  const providerShortBadge = useMemo(
    () => formatProviderShortBadge(session.provider || nativeCapabilities?.provider),
    [session.provider, nativeCapabilities?.provider],
  );
  const friendlyModelLabel = useMemo(
    () => resolveFriendlyModelLabel(modelGroups, session.provider, session.model),
    [modelGroups, session.provider, session.model],
  );
  const effectiveProviderGroups = useMemo<ProviderModelGroup[]>(() => {
    if (modelGroups.byProvider && modelGroups.byProvider.length > 0) {
      return modelGroups.byProvider;
    }
    const currentProvId = session.provider || "default";
    const groups: ProviderModelGroup[] = [
      {
        providerId: currentProvId,
        providerLabel: formatProviderShortBadge(currentProvId),
        isCurrent: true,
        models: modelGroups.primary,
      },
    ];
    if (modelGroups.others.length > 0) {
      const othersByProv = new Map<string, ProviderModelGroup>();
      for (const m of modelGroups.others) {
        const pid = m.provider ?? "other";
        let g = othersByProv.get(pid);
        if (!g) {
          g = {
            providerId: pid,
            providerLabel: m.providerLabel ?? formatProviderShortBadge(pid),
            isCurrent: false,
            models: [],
          };
          othersByProv.set(pid, g);
        }
        g.models.push(m);
      }
      groups.push(...othersByProv.values());
    }
    return groups;
  }, [modelGroups, session.provider]);

  const currentProviderGroup = useMemo<ProviderModelGroup | undefined>(
    () =>
      effectiveProviderGroups.find(
        (g) => normalizeProviderKey(g.providerId) === normalizeProviderKey(session.provider),
      ) ?? effectiveProviderGroups.find((g) => g.isCurrent),
    [effectiveProviderGroups, session.provider],
  );

  const activeSessionModelMeta = useMemo<ModelGroupItem | undefined>(() => {
    const inGroup = currentProviderGroup?.models.find((m) => m.id === session.model);
    if (inGroup) return inGroup;
    return modelGroups.primary.find((m) => m.id === session.model);
  }, [currentProviderGroup, modelGroups.primary, session.model]);

  const activeSessionEffortState = useMemo(() => {
    const capMatchesProvider =
      nativeCapabilities &&
      normalizeProviderKey(nativeCapabilities.provider) === normalizeProviderKey(session.provider);
    return resolveModelEffortState({
      provider: session.provider,
      currentEffort: session.effort,
      modelSupportedEfforts: activeSessionModelMeta?.supportedEfforts,
      modelSupportsEffort: activeSessionModelMeta?.supportsEffort,
      sessionAvailableEfforts: capMatchesProvider ? nativeCapabilities?.availableEfforts : undefined,
      sessionSupportsEffort: capMatchesProvider ? nativeCapabilities?.supportsEffort : undefined,
      providerAvailableEfforts: currentProviderGroup?.availableEfforts,
      providerSupportsEffort: currentProviderGroup?.supportsEffort,
      includeCurrentEffort: false,
    });
  }, [
    session.provider,
    session.effort,
    activeSessionModelMeta?.supportedEfforts,
    activeSessionModelMeta?.supportsEffort,
    nativeCapabilities,
    currentProviderGroup?.availableEfforts,
    currentProviderGroup?.supportsEffort,
  ]);

  const displayedSessionEffort = useMemo(() => {
    if (!activeSessionEffortState.supportsEffort || activeSessionEffortState.choices.length === 0) {
      return session.effort;
    }
    return reconcileEffortForProvider(
      session.effort,
      session.provider,
      activeSessionEffortState.choices,
    );
  }, [
    activeSessionEffortState.supportsEffort,
    activeSessionEffortState.choices,
    session.effort,
    session.provider,
  ]);

  const activeTabGroup = useMemo<ProviderModelGroup | undefined>(() => {
    const normSelected = normalizeProviderKey(selectedProviderTab);
    return (
      effectiveProviderGroups.find((g) => normalizeProviderKey(g.providerId) === normSelected) ??
      effectiveProviderGroups.find((g) => g.isCurrent) ??
      effectiveProviderGroups[0]
    );
  }, [effectiveProviderGroups, selectedProviderTab]);

  const activeTabProviderId = activeTabGroup?.providerId ?? session.provider;
  const isCrossProviderPreview =
    normalizeProviderKey(activeTabProviderId) !== normalizeProviderKey(session.provider);

  const activeTabEffortState = useMemo(() => {
    if (!isCrossProviderPreview) return activeSessionEffortState;
    const allModelsExplicitlyUnsupported =
      Boolean(activeTabGroup?.models.length) &&
      activeTabGroup!.models.every(
        (m) =>
          m.supportsEffort === false ||
          (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length === 0),
      );
    return resolveModelEffortState({
      provider: activeTabProviderId,
      currentEffort: pendingEffortByProvider[activeTabProviderId] ?? null,
      providerAvailableEfforts: activeTabGroup?.availableEfforts,
      providerSupportsEffort:
        activeTabGroup?.supportsEffort !== undefined
          ? activeTabGroup.supportsEffort
          : allModelsExplicitlyUnsupported
            ? false
            : undefined,
      includeCurrentEffort: false,
    });
  }, [
    isCrossProviderPreview,
    activeSessionEffortState,
    activeTabGroup,
    activeTabProviderId,
    pendingEffortByProvider,
  ]);

  const activeTabEffortChoices = activeTabEffortState.choices;

  const activeTabEffortValue = useMemo(() => {
    if (!isCrossProviderPreview) return displayedSessionEffort;
    return (
      pendingEffortByProvider[activeTabProviderId] ??
      reconcileEffortForProvider(
        displayedSessionEffort,
        activeTabProviderId,
        activeTabEffortState.supportsEffort ? activeTabEffortChoices : [],
      )
    );
  }, [
    isCrossProviderPreview,
    displayedSessionEffort,
    pendingEffortByProvider,
    activeTabProviderId,
    activeTabEffortState.supportsEffort,
    activeTabEffortChoices,
  ]);

  const visibleModelGroups = useMemo<ProviderModelGroup[]>(() => {
    const q = modelSearchQuery.trim().toLowerCase();
    if (!q) {
      return activeTabGroup ? [activeTabGroup] : [];
    }
    const matched: ProviderModelGroup[] = [];
    for (const group of effectiveProviderGroups) {
      const badge = formatProviderShortBadge(group.providerId).toLowerCase();
      const provLabel = group.providerLabel.toLowerCase();
      const provMatches = badge.includes(q) || provLabel.includes(q) || group.providerId.toLowerCase().includes(q);
      const models = provMatches
        ? group.models
        : group.models.filter(
            (m) => m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
          );
      if (models.length > 0) {
        matched.push({ ...group, models });
      }
    }
    return matched;
  }, [modelSearchQuery, activeTabGroup, effectiveProviderGroups]);

  const pinnedFavoriteModels = useMemo(() => {
    if (favoriteModelKeys.length === 0) return [];
    const q = modelSearchQuery.trim().toLowerCase();
    const out: Array<{ group: ProviderModelGroup; model: ModelGroupItem; key: string }> = [];
    const seen = new Set<string>();
    for (const group of effectiveProviderGroups) {
      for (const m of group.models) {
        const targetProv = m.provider ?? group.providerId;
        const key = makeFavoriteModelKey(targetProv, m.id);
        if (!favoriteModelKeySet.has(key) || seen.has(key)) continue;
        if (q) {
          const hay = `${m.label} ${m.id} ${group.providerLabel} ${formatProviderShortBadge(targetProv)}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        seen.add(key);
        out.push({ group, model: m, key });
      }
    }
    // Preserve pinned order from favoriteModelKeys
    const order = new Map(favoriteModelKeys.map((k, idx) => [k, idx]));
    out.sort((a, b) => (order.get(a.key) ?? 999) - (order.get(b.key) ?? 999));
    return out;
  }, [favoriteModelKeys, favoriteModelKeySet, effectiveProviderGroups, modelSearchQuery]);

  const uninstalledProviders = modelGroups.uninstalledProviders ?? [];

  const handleSubmitCustomModel = () => {
    const nextModel = customModelInput.trim();
    if (!nextModel) return;
    const nextEffort =
      isCrossProviderPreview && activeTabEffortState.supportsEffort
        ? activeTabEffortValue
        : undefined;
    setModelMenuOpen(false);
    void onSwitchModel(nextModel, nextEffort, activeTabProviderId);
  };
  const activeSendShortcut = sendShortcut ?? localSendShortcut;
  const activeSendShortcutRef = useRef<ComposerSendShortcut>(activeSendShortcut);
  activeSendShortcutRef.current = activeSendShortcut;
  const promptRef = useRef<string>(prompt);
  promptRef.current = prompt;

  const voice = useVoiceDictation({
    sessionId: session.id,
    isImeComposing: composerIme.isRecentlyComposing,
    onFinalTranscript: (recognizedText) => {
      if (isViewingOlderSegment || !recognizedText.trim()) return;
      const el = textareaRef.current;
      const current = el?.value ?? promptRef.current;
      const selStart = el?.selectionStart ?? current.length;
      const selEnd = el?.selectionEnd ?? selStart;
      const { value: nextValue, caret } = insertVoiceTextAtCursor(
        current,
        recognizedText,
        selStart,
        selEnd,
      );
      setPromptProgrammatically(nextValue);
      setCaretPos(caret);
      window.requestAnimationFrame(() => {
        syncTextareaHeight();
        const targetEl = textareaRef.current;
        if (!targetEl) return;
        targetEl.focus();
        try {
          targetEl.setSelectionRange(caret, caret);
        } catch {
          // ignore selection errors on detached elements
        }
      });
    },
  });

  // Global Cmd+Shift+E / Ctrl+Shift+E keyboard shortcut to cycle reasoning effort cleanly
  useEffect(() => {
    if (typeof window === "undefined" || !isFocusedPane || isViewingOlderSegment || blindRaceAlias) {
      return;
    }
    if (!activeSessionEffortState.supportsEffort || activeSessionEffortState.choices.length <= 1) {
      return;
    }
    const onCycleEffort = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "e" && e.code !== "KeyE") return;
      if (composerIme.isImeEnterOrComposing(e)) return;
      const nextEffort = cycleNextReasoningEffort(
        displayedSessionEffort,
        activeSessionEffortState.choices,
      );
      if (!nextEffort) return;
      e.preventDefault();
      void onSwitchModel(session.model, nextEffort, session.provider);
    };
    window.addEventListener("keydown", onCycleEffort);
    return () => window.removeEventListener("keydown", onCycleEffort);
  }, [
    isFocusedPane,
    isViewingOlderSegment,
    blindRaceAlias,
    activeSessionEffortState.supportsEffort,
    activeSessionEffortState.choices,
    displayedSessionEffort,
    composerIme,
    onSwitchModel,
    session.model,
    session.provider,
  ]);

  // Global Alt+V push-to-talk toggle while viewing a writable session
  useEffect(() => {
    if (typeof window === "undefined" || isViewingOlderSegment) return;
    const onAltV = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key.toLowerCase() !== "v" && e.code !== "KeyV") return;
      if (composerIme.isImeEnterOrComposing(e)) return;
      e.preventDefault();
      voice.toggle();
    };
    window.addEventListener("keydown", onAltV);
    return () => window.removeEventListener("keydown", onAltV);
  }, [isViewingOlderSegment, composerIme, voice]);

  // Listen for `"nous:insert-composer-ref"` drafts (e.g. Diff Studio commit/PR prep) — NEVER auto-sends
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleInsertRef = (evt: Event) => {
      if (isViewingOlderSegment) return;
      const detail = (evt as CustomEvent<unknown>).detail;
      let text = "";
      let targetSessionId: string | null | undefined;
      let mode: "append" | "replace" = "append";
      if (typeof detail === "string") {
        text = detail;
      } else if (detail && typeof detail === "object") {
        const obj = detail as Partial<InsertComposerRefDetail>;
        text = typeof obj.text === "string" ? obj.text : "";
        targetSessionId = obj.sessionId;
        if (obj.mode === "replace" || obj.mode === "append") {
          mode = obj.mode;
        }
      }
      if (!text.trim()) return;
      if (targetSessionId && targetSessionId !== session.id) return;
      const nextText = mergeComposerInsertedText(promptRef.current, text, mode);
      setPromptProgrammatically(nextText);
      window.requestAnimationFrame(() => {
        syncTextareaHeight();
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(nextText.length, nextText.length);
        } catch {
          // ignore detached selection errors
        }
      });
    };
    window.addEventListener(INSERT_COMPOSER_REF_EVENT, handleInsertRef);
    return () => {
      window.removeEventListener(INSERT_COMPOSER_REF_EVENT, handleInsertRef);
    };
  }, [isViewingOlderSegment, session.id, setPromptProgrammatically, syncTextareaHeight, textareaRef]);

  // Live-sync send-shortcut preference dispatched by SettingsView (`nous:send-shortcut-changed`) or other tabs
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleShortcutSync = (evt: Event) => {
      const next = resolveSendShortcutFromWindowEvent(evt);
      setLocalSendShortcut(next);
      if (onChangeSendShortcut && next !== activeSendShortcutRef.current) {
        onChangeSendShortcut(next);
      }
    };
    window.addEventListener(SEND_SHORTCUT_CHANGED_EVENT, handleShortcutSync);
    window.addEventListener("storage", handleShortcutSync);
    return () => {
      window.removeEventListener(SEND_SHORTCUT_CHANGED_EVENT, handleShortcutSync);
      window.removeEventListener("storage", handleShortcutSync);
    };
  }, [onChangeSendShortcut]);

  // `@` Context Mention popover state
  const [caretPos, setCaretPos] = useState<number>(prompt.length);
  const [mentionActiveIdx, setMentionActiveIdx] = useState<number>(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);

  // `/` Prompt Template Picker & Variable-Fill Dialog state
  const fetchedPromptTemplates = usePromptTemplates(
    promptTemplates === undefined ? (hubUrl ?? "") : "",
    session.botId,
  );
  const resolvedPromptTemplates = promptTemplates ?? fetchedPromptTemplates;
  const [templatePopoverOpen, setTemplatePopoverOpen] = useState<boolean>(false);
  const [templatePopoverQuery, setTemplatePopoverQuery] = useState<string>("");
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const [activeTemplateForVars, setActiveTemplateForVars] = useState<PromptTemplateRecord | null>(
    null,
  );
  const [templateInsertContext, setTemplateInsertContext] = useState<{
    source: "slash" | "popover";
    range: { start: number; end: number } | null;
  }>({ source: "slash", range: null });
  const slashPickerHostRef = useRef<HTMLDivElement | null>(null);
  const plusTriggerBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!templatePopoverOpen || typeof document === "undefined") return;
    const onDocMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (slashPickerHostRef.current?.contains(target)) return;
      if (plusTriggerBtnRef.current?.contains(target)) return;
      setTemplatePopoverOpen(false);
      setTemplatePopoverQuery("");
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [templatePopoverOpen]);

  const popoverSlashCommands = useMemo(() => {
    if (matchedSlashCommands.length === 0) return SLASH_COMMANDS;
    const seen = new Set<string>(SLASH_COMMANDS.map((c) => c.cmd));
    const extra = matchedSlashCommands.filter((c) => !seen.has(c.cmd));
    return extra.length > 0 ? [...SLASH_COMMANDS, ...extra] : SLASH_COMMANDS;
  }, [matchedSlashCommands]);

  const activeSlashRange = useMemo(() => {
    if (isViewingOlderSegment) return null;
    const range = detectActiveSlashTemplateRange(prompt, caretPos);
    if (!range) return null;
    if (dismissedSlashKey === `${range.start}:${prompt}`) return null;
    return range;
  }, [prompt, caretPos, isViewingOlderSegment, dismissedSlashKey]);
  const activeSlashQuery = activeSlashRange?.query ?? null;

  useEffect(() => {
    if (dismissedSlashKey !== null) {
      const range = detectActiveSlashTemplateRange(prompt, caretPos);
      if (!range || dismissedSlashKey !== `${range.start}:${prompt}`) {
        setDismissedSlashKey(null);
      }
    }
  }, [prompt, caretPos, dismissedSlashKey]);

  const slashPickerEntries = useMemo(() => {
    if (templatePopoverOpen) {
      return buildSlashPickerEntries({
        templates: resolvedPromptTemplates,
        commands: popoverSlashCommands,
        nativeCommands: effectiveNativeCommands,
        query: templatePopoverQuery,
        includeCommands: true,
      });
    }
    if (activeSlashQuery !== null) {
      return buildSlashPickerEntries({
        templates: resolvedPromptTemplates,
        commands: activeSlashRange && activeSlashRange.start > 0 ? [] : matchedSlashCommands,
        nativeCommands: effectiveNativeCommands,
        query: activeSlashQuery,
        includeCommands: activeSlashRange ? activeSlashRange.start === 0 : true,
      });
    }
    return [] as SlashPickerEntry[];
  }, [
    templatePopoverOpen,
    templatePopoverQuery,
    activeSlashQuery,
    activeSlashRange,
    resolvedPromptTemplates,
    popoverSlashCommands,
    matchedSlashCommands,
    effectiveNativeCommands,
  ]);

  const showUnifiedSlashPicker =
    templatePopoverOpen || (activeSlashQuery !== null && slashPickerEntries.length > 0);
  const effectiveSlashHintsOpen = showUnifiedSlashPicker || showSlashHints;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [templatePopoverOpen, templatePopoverQuery, activeSlashQuery, setSlashActiveIdx]);

  const insertTemplateBodyIntoComposer = (
    renderedText: string,
    ctx: { source: "slash" | "popover"; range: { start: number; end: number } | null },
  ) => {
    const current = textareaRef.current?.value ?? prompt;
    let nextText: string;
    let nextCaret: number;
    if (ctx.source === "slash" && ctx.range) {
      const applied = applySlashTemplateInsertion(current, ctx.range, renderedText);
      nextText = applied.nextText;
      nextCaret = applied.nextCaret;
    } else if (ctx.source === "slash" || current.trimStart().startsWith("/")) {
      nextText = renderedText;
      nextCaret = renderedText.length;
    } else if (current.trim().length === 0) {
      nextText = renderedText;
      nextCaret = renderedText.length;
    } else {
      const sep = current.endsWith("\n") ? "\n" : "\n\n";
      nextText = `${current}${sep}${renderedText}`;
      nextCaret = nextText.length;
    }
    setPromptProgrammatically(nextText);
    setCaretPos(nextCaret);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {
          // Ignore detached selection errors
        }
      });
    }
  };

  const handleSelectSlashEntry = (entry: SlashPickerEntry) => {
    const source: "slash" | "popover" = templatePopoverOpen ? "popover" : "slash";
    const rangeSnapshot = activeSlashRange
      ? { start: activeSlashRange.start, end: activeSlashRange.end }
      : null;
    setTemplatePopoverOpen(false);
    setTemplatePopoverQuery("");
    if (entry.kind === "command") {
      executeSlashCommand(entry.cmd);
      textareaRef.current?.focus();
      return;
    }
    if (entry.kind === "native" || entry.kind === "native_skill") {
      const cmd = entry.command;
      const currentDraft = textareaRef.current?.value ?? prompt;
      if (source === "slash" && rangeSnapshot && rangeSnapshot.start > 0) {
        const stripped = applySlashTemplateInsertion(currentDraft, rangeSnapshot, "");
        setPromptProgrammatically(stripped.nextText.trimEnd());
      } else if (source === "slash" || currentDraft.trimStart().startsWith("/")) {
        setPromptProgrammatically("");
      }
      if (cmd.action === "mode_toggle") {
        if (onTogglePlanMode) {
          void onTogglePlanMode(cmd.targetModeId);
        } else if (cmd.targetModeId && onSetMode) {
          void onSetMode(cmd.targetModeId);
        }
        textareaRef.current?.focus();
        return;
      }
      if (cmd.action === "immediate") {
        const lowerName = cmd.name.trim().toLowerCase();
        if (lowerName === "compact" || cmd.semanticTags.includes("compact")) {
          void onTriggerCompact?.();
        } else {
          void onSendImmediateCommand?.(`/${cmd.name.trim().replace(/^\//, "")}`);
        }
        textareaRef.current?.focus();
        return;
      }
      if (cmd.action === "nous_remap") {
        const target = (cmd.remapTarget ?? "").trim().toLowerCase();
        if (target === "/model" || target === "/effort") {
          setModelMenuOpen(true);
        } else if (target === "/rename") {
          onOpenRenameTitle?.();
        } else if (target) {
          executeSlashCommand(target);
        }
        textareaRef.current?.focus();
        return;
      }
      // action === "prompt_prefix" (and Tier 3 skills): insert highlighted removable chip, never auto-submit!
      setResolvedActiveNativeCommand(cmd);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    const tpl = entry.template;
    const vars = mergeTemplateVariables(tpl.variables, tpl.body);
    if (vars.length === 0) {
      insertTemplateBodyIntoComposer(tpl.body, { source, range: rangeSnapshot });
      return;
    }
    if (source === "slash" && (!rangeSnapshot || rangeSnapshot.start === 0)) {
      setPromptProgrammatically("");
    }
    setTemplateInsertContext({ source, range: rangeSnapshot });
    setActiveTemplateForVars(tpl);
  };

  const activeMentionRange = useMemo(
    () => (effectiveSlashHintsOpen ? null : detectActiveMentionQuery(prompt, caretPos)),
    [prompt, caretPos, effectiveSlashHintsOpen],
  );
  const matchedMentionItems = useMemo(
    () =>
      activeMentionRange && activeMentionRange.start !== dismissedMentionStart
        ? filterMentionItems(mentionItems, activeMentionRange.query)
        : [],
    [activeMentionRange, dismissedMentionStart, mentionItems],
  );
  const showMentionMenu = matchedMentionItems.length > 0;

  useEffect(() => {
    setMentionActiveIdx(0);
    if (!activeMentionRange) {
      setDismissedMentionStart(null);
    }
  }, [activeMentionRange?.start, activeMentionRange?.query]);

  const handleSelectMention = (item: ComposerMentionItem) => {
    if (!activeMentionRange) return;
    const { nextText, nextCaret } = applyMentionInsertion(prompt, activeMentionRange, item);
    setDismissedMentionStart(null);
    setPromptProgrammatically(nextText);
    setCaretPos(nextCaret);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {
          // Ignore detached selection errors
        }
      });
    }
  };

  // Image Attachment Lightbox & self-healing signed URL state (single guarded retry per artifact)
  const [lightboxId, setLightboxId] = useState<string | null>(initialLightboxAttachmentId);
  const [lightboxZoom, setLightboxZoom] = useState<number>(1);
  const [videoPreviewId, setVideoPreviewId] = useState<string | null>(
    initialVideoPreviewAttachmentId,
  );
  const [refreshedPreviewUrls, setRefreshedPreviewUrls] = useState<Record<string, string>>({});
  const [failedImageThumbIds, setFailedImageThumbIds] = useState<Record<string, boolean>>({});
  const [failedVideoThumbIds, setFailedVideoThumbIds] = useState<Record<string, boolean>>({});
  const refreshAttemptedIdsRef = useRef<Set<string>>(new Set());

  const resolveComposerAttachmentUrl = (att: PendingAttachment): string | null => {
    const refreshed = refreshedPreviewUrls[att.id];
    if (refreshed) return refreshed;
    if (att.previewUrl) return att.previewUrl;
    if (att.artifact) return resolveArtifactDownloadUrl(att.artifact, hubUrl);
    return null;
  };

  const handleComposerMediaError = (
    att: PendingAttachment,
    markFailed: () => void,
  ) => {
    const artifactId = att.kind === "artifact" ? att.artifact?.artifactId : undefined;
    if (artifactId && hubUrl?.trim() && !refreshAttemptedIdsRef.current.has(att.id)) {
      refreshAttemptedIdsRef.current.add(att.id);
      void refreshArtifactDownloadUrl(hubUrl, artifactId).then((fresh) => {
        if (fresh) {
          setRefreshedPreviewUrls((prev) => ({ ...prev, [att.id]: fresh }));
        } else {
          markFailed();
        }
      });
      return;
    }
    markFailed();
  };

  const imageAttachments = useMemo(
    () =>
      attachments.filter(
        (att) =>
          isImageAttachment(att) &&
          Boolean(
            refreshedPreviewUrls[att.id] ||
              att.previewUrl ||
              (att.artifact ? resolveArtifactDownloadUrl(att.artifact, hubUrl) : null),
          ) &&
          !failedImageThumbIds[att.id],
      ),
    [attachments, refreshedPreviewUrls, failedImageThumbIds, hubUrl],
  );
  const activeVideoPreviewItem = useMemo(() => {
    if (!videoPreviewId) return null;
    const found = attachments.find((a) => a.id === videoPreviewId);
    if (!found || !isVideoAttachment(found)) return null;
    const src =
      refreshedPreviewUrls[found.id] ||
      found.previewUrl ||
      (found.artifact ? resolveArtifactDownloadUrl(found.artifact, hubUrl) : null);
    return src ? { attachment: found, src } : null;
  }, [attachments, videoPreviewId, refreshedPreviewUrls, hubUrl]);

  useEffect(() => {
    if (videoPreviewId && !activeVideoPreviewItem) {
      setVideoPreviewId(null);
    }
  }, [videoPreviewId, activeVideoPreviewItem]);
  const activeLightboxIdx = useMemo(
    () => (lightboxId ? imageAttachments.findIndex((a) => a.id === lightboxId) : -1),
    [imageAttachments, lightboxId],
  );
  const activeLightboxItem =
    activeLightboxIdx >= 0 ? (imageAttachments[activeLightboxIdx] ?? null) : null;

  useEffect(() => {
    if (lightboxId && activeLightboxIdx < 0) {
      setLightboxId(null);
      setLightboxZoom(1);
    }
  }, [lightboxId, activeLightboxIdx]);

  useEffect(() => {
    if (!activeLightboxItem || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft" && imageAttachments.length > 1) {
        e.preventDefault();
        const prevIdx = (activeLightboxIdx - 1 + imageAttachments.length) % imageAttachments.length;
        setLightboxId(imageAttachments[prevIdx]!.id);
        setLightboxZoom(1);
      } else if (e.key === "ArrowRight" && imageAttachments.length > 1) {
        e.preventDefault();
        const nextIdx = (activeLightboxIdx + 1) % imageAttachments.length;
        setLightboxId(imageAttachments[nextIdx]!.id);
        setLightboxZoom(1);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        setLightboxZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))));
      } else if (e.key === "-") {
        e.preventDefault();
        setLightboxZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))));
      } else if (e.key === "0") {
        e.preventDefault();
        setLightboxZoom(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeLightboxItem, activeLightboxIdx, imageAttachments]);

  const shortcutLabels = formatSendShortcutLabels(activeSendShortcut, isMac);
  const suppressDesktopShortcutHints = Boolean(
    isMobileViewport ||
      (typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches &&
        window.matchMedia("(hover: none)").matches),
  );
  const hasStashedDraft = Boolean(
    rollbackEdit &&
      (rollbackEdit.stashedDraft.text.trim().length > 0 ||
        rollbackEdit.stashedDraft.attachments.length > 0),
  );
  const isRollbackEdit = Boolean(rollbackEdit);
  const canSendCurrentPrompt = Boolean(
    prompt.trim() || resolvedActiveNativeCommand || attachments.length > 0,
  );
  const isSendDisabled =
    isViewingOlderSegment ||
    sending ||
    (isRollbackEdit && (isRunning || rollingBackTurn !== null)) ||
    !canSendCurrentPrompt;
  const permissionCode =
    session.status === "awaiting_approval"
      ? "L2"
      : permissionLevel === "L0"
        ? "L0"
        : "L1";
  const permissionDesc =
    session.status === "awaiting_approval"
      ? "审批"
      : permissionLevel === "L0"
        ? "只读"
        : "自动";
  const permissionTooltip =
    permissionLevel === "L0"
      ? `L0 只读模式：仅允许读取与检索，禁止修改文件或执行命令（Bot 上限：${botPermissionBadgeShortLabel}）`
      : `L1 自动读写：常规编辑自动执行，L2 高危操作仍强制人工审批（Bot 上限：${botPermissionBadgeShortLabel}）`;

  return (
    <div className="nous-composer-container" style={{ padding: "6px 16px 14px", flexShrink: 0 }}>
      <div className="nous-composer-inner">
        {/* Unified 3-Section Slash Picker: Native Commands (incl. /plan) + Nous Actions + Prompt Templates (+ Search-only CLI Skills) */}
        <div ref={slashPickerHostRef}>
          <PromptTemplatePicker
            open={showUnifiedSlashPicker}
            mode={templatePopoverOpen ? "popover" : "slash"}
            entries={slashPickerEntries}
            activeIdx={slashActiveIdx}
            onChangeActiveIdx={setSlashActiveIdx}
            providerBadge={providerShortBadge}
            capabilitiesSource={nativeCapabilities?.source ?? null}
            isPlanMode={isPlanMode}
            searchQuery={templatePopoverQuery}
            onSearchQueryChange={setTemplatePopoverQuery}
            onSelectEntry={handleSelectSlashEntry}
            onOpenManager={() => {
              setTemplatePopoverOpen(false);
              setTemplatePopoverQuery("");
              if (onOpenTemplateManager) {
                onOpenTemplateManager();
              } else {
                dispatchOpenTemplateManager({ botId: session.botId });
              }
            }}
            onClose={() => {
              if (templatePopoverOpen) {
                setTemplatePopoverOpen(false);
                setTemplatePopoverQuery("");
              } else if (activeSlashRange) {
                setDismissedSlashKey(`${activeSlashRange.start}:${prompt}`);
              }
              textareaRef.current?.focus();
            }}
          />
        </div>

        {/* `@` Context Mention Keyboard-Navigable Menu */}
        {showMentionMenu && (
          <div
            className="radix-menu nous-composer-mention-menu"
            data-testid="composer-mention-menu"
            role="listbox"
            aria-label="引用上下文"
          >
            <div style={{ padding: "4px 8px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
              引用 Bot / 需求 / 节点 / 文件
            </div>
            {matchedMentionItems.map((item, idx) => {
              const selected = idx === mentionActiveIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid="composer-mention-option"
                  className="radix-menu-item"
                  style={{
                    width: "100%",
                    border: "none",
                    background: selected ? "var(--bg-active)" : "transparent",
                    color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                  }}
                  onMouseEnter={() => setMentionActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectMention(item);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                    <MentionKindIcon kind={item.kind} />
                    <span
                      style={{
                        fontWeight: 550,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {item.label}
                    </span>
                  </span>
                  {item.subtitle && (
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        color: "var(--text-muted)",
                        maxWidth: 130,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      {item.subtitle}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Rollback-Edit Mode Banner attached directly above Composer card */}
        {rollbackEdit && (
          <div
            data-testid="composer-rollback-edit-banner"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              padding: "7px 12px",
              borderRadius: "14px 14px 0 0",
              border: "1px solid var(--status-warn)",
              borderBottom: "none",
              background: "color-mix(in srgb, var(--status-warn) 10%, var(--bg-surface))",
              fontSize: 12,
              color: "var(--text-primary)",
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
              <RotateCcw size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
              <span style={{ fontWeight: 600 }}>
                {formatRollbackEditBannerText(rollbackEdit)}
              </span>
              {hasStashedDraft && (
                <span className="ui-badge" style={{ fontSize: 10.5 }}>
                  已暂存原草稿
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="cancel-rollback-edit-btn"
              className="ui-btn ui-btn-xs"
              onClick={() => onCancelRollbackEdit?.()}
              title="退出编辑模式并恢复暂存草稿 (Esc)"
              style={{ flexShrink: 0 }}
            >
              <X size={12} />
              <span>取消并恢复草稿</span>
            </button>
          </div>
        )}

        {/* Plan Mode / Compaction / Active Goal Slim Status Banners directly above Composer card */}
        {!rollbackEdit && compacting && (
          <div
            data-testid="composer-compacting-banner"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 12px",
              borderRadius: "14px 14px 0 0",
              border: "1px solid color-mix(in srgb, var(--accent-primary) 42%, var(--border-strong))",
              borderBottom: "none",
              background: "color-mix(in srgb, var(--accent-primary) 8%, var(--bg-surface))",
              fontSize: 12,
              color: "var(--text-primary)",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontWeight: 550 }}>
              <Loader2 size={13} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span>🗜️ 底层正在原地压缩上下文…</span>
            </span>
          </div>
        )}

        {!rollbackEdit && !compacting && goalState && (
          <div
            data-testid="composer-goal-banner"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "6px 12px",
              borderRadius: "14px 14px 0 0",
              border: "1px solid color-mix(in srgb, var(--accent-teal) 45%, var(--border-strong))",
              borderBottom: "none",
              background: "color-mix(in srgb, var(--accent-teal) 9%, var(--bg-surface))",
              fontSize: 12,
              color: "var(--text-primary)",
            }}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 550 }}>
              🎯 Goal {goalState.status.toLowerCase() === "paused" ? "已暂停" : "运行中"}：{goalState.objective}
            </span>
            {typeof goalState.tokensUsed === "number" && typeof goalState.tokenBudget === "number" && goalState.tokenBudget > 0 && (
              <span className="ui-badge mono" style={{ fontSize: 10.5, flexShrink: 0 }}>
                {Math.round(goalState.tokensUsed / 1000)}K / {Math.round(goalState.tokenBudget / 1000)}K
              </span>
            )}
          </div>
        )}

        {!rollbackEdit && !compacting && !goalState && isPlanMode && (
          <div
            data-testid="composer-plan-mode-banner"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              padding: "6px 12px",
              borderRadius: "14px 14px 0 0",
              border: "1px solid color-mix(in srgb, var(--accent-primary) 58%, var(--border-strong))",
              borderBottom: "none",
              background: "color-mix(in srgb, var(--accent-primary) 9%, var(--bg-surface))",
              fontSize: 12,
              color: "var(--text-primary)",
            }}
          >
            <span style={{ fontWeight: 550 }}>
              📐 Plan 模式已开启：先输出完整方案，不直接修改文件
            </span>
            <button
              type="button"
              data-testid="composer-exit-plan-btn"
              className="ui-btn ui-btn-xs"
              disabled={switchingMode}
              onClick={() => void onTogglePlanMode?.()}
              title="退出 Plan 模式并恢复默认模式 (Shift+Tab)"
              style={{ flexShrink: 0 }}
            >
              <span>退出 Plan</span>
            </button>
          </div>
        )}

        <div
          className="nous-composer-card"
          data-testid="composer-card"
          data-rollback-edit={isRollbackEdit ? "true" : "false"}
          data-plan-mode={isPlanMode ? "true" : "false"}
          data-has-top-banner={
            isRollbackEdit || compacting || Boolean(goalState) || isPlanMode ? "true" : "false"
          }
          data-send-shortcut={activeSendShortcut}
        >
          {/* Attachment Strip: 68x68 Image Cards + 116x68 Video Preview Cards + Compact File Chips */}
          {attachments.length > 0 && (
            <div className="nous-composer-attachments-strip" data-testid="composer-attachments-strip">
              {attachments.map((att) => {
                const status = att.status ?? "ready";
                const resolvedImgSrc = isImageAttachment(att) ? resolveComposerAttachmentUrl(att) : null;
                const showThumb = isImageAttachment(att) && Boolean(resolvedImgSrc);
                if (showThumb && resolvedImgSrc) {
                  const thumbBroken = Boolean(failedImageThumbIds[att.id]);
                  return (
                    <div
                      key={att.id}
                      className="nous-composer-thumb-card"
                      data-testid="composer-image-thumb"
                      data-attachment-id={att.id}
                      data-upload-status={status}
                    >
                      {thumbBroken ? (
                        <div
                          className="nous-composer-thumb-fallback"
                          data-testid="composer-image-fallback"
                          title={`${att.label}（缩略图不可用）`}
                        >
                          <ImageOff size={16} style={{ flexShrink: 0 }} />
                          <span
                            style={{
                              width: "100%",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {att.label}
                          </span>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="nous-composer-thumb-trigger"
                          data-testid="composer-image-thumb-btn"
                          title={`点击预览 ${att.label}${att.byteSize ? ` (${formatAttachmentBytes(att.byteSize)})` : ""}`}
                          aria-label={`预览图片 ${att.label}`}
                          onClick={() => {
                            setLightboxId(att.id);
                            setLightboxZoom(1);
                          }}
                        >
                          <img
                            src={resolvedImgSrc}
                            alt={att.label}
                            className="nous-composer-thumb-img"
                            onError={() =>
                              handleComposerMediaError(att, () =>
                                setFailedImageThumbIds((prev) =>
                                  prev[att.id] ? prev : { ...prev, [att.id]: true },
                                ),
                              )
                            }
                          />
                          {status === "uploading" && (
                            <span
                              className="nous-composer-thumb-uploading"
                              data-testid="composer-thumb-uploading-ring"
                              aria-label="正在上传图片"
                            >
                              <Loader2 size={16} className="animate-spin" />
                              {typeof att.uploadProgressPct === "number" && (
                                <span
                                  className="mono"
                                  data-testid="composer-upload-progress"
                                  style={{ fontSize: 10, fontWeight: 600 }}
                                >
                                  {Math.min(100, Math.max(0, Math.round(att.uploadProgressPct)))}%
                                </span>
                              )}
                              <span className="nous-composer-upload-progress-track" aria-hidden="true">
                                <span
                                  className="nous-composer-upload-progress-fill"
                                  style={{
                                    width: `${Math.min(100, Math.max(6, att.uploadProgressPct ?? 0))}%`,
                                  }}
                                />
                              </span>
                            </span>
                          )}
                        </button>
                      )}

                      {status === "error" && (
                        <button
                          type="button"
                          className="nous-composer-thumb-error-bar"
                          data-testid="composer-attachment-retry-btn"
                          title={att.errorMessage || "上传失败，点击重试"}
                          aria-label={`重试上传 ${att.label}`}
                          onClick={() => onRetryAttachment?.(att.id)}
                        >
                          <RotateCcw size={13} />
                          <span>重试</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="nous-composer-thumb-remove"
                        data-testid="composer-attachment-remove-btn"
                        onClick={() => onRemoveAttachment(att.id)}
                        aria-label={status === "uploading" ? `取消上传 ${att.label}` : `移除附件 ${att.label}`}
                        title={status === "uploading" ? "取消上传" : "移除附件"}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  );
                }

                const isVideo = isVideoAttachment(att);
                const videoSrc = isVideo ? resolveComposerAttachmentUrl(att) : null;
                const progressText = status === "uploading" ? formatUploadProgressLabel(att) : "";

                if (isVideo) {
                  const canPreviewVideo = status === "ready" && Boolean(videoSrc);
                  const videoThumbBroken = Boolean(failedVideoThumbIds[att.id]);
                  const sizeShort = formatAttachmentBytes(att.byteSize);
                  return (
                    <div
                      key={att.id}
                      className="nous-composer-video-card"
                      data-testid="composer-video-card"
                      data-attachment-id={att.id}
                      data-attachment-kind="video"
                      data-upload-status={status}
                      title={att.errorMessage || `${att.label}${sizeShort ? ` (${sizeShort})` : ""}`}
                    >
                      <button
                        type="button"
                        className="nous-composer-video-card-trigger"
                        data-testid={canPreviewVideo ? "composer-video-preview-btn" : "composer-video-card-body"}
                        disabled={!canPreviewVideo}
                        aria-label={`预览视频 ${att.label}`}
                        onClick={() => {
                          if (canPreviewVideo) setVideoPreviewId(att.id);
                        }}
                      >
                        {videoSrc && !videoThumbBroken ? (
                          <video
                            src={appendVideoFirstFrameFragment(videoSrc)}
                            muted
                            playsInline
                            preload="metadata"
                            className="nous-composer-video-thumb"
                            onLoadedMetadata={(e) => {
                              const v = e.currentTarget;
                              if (v.currentTime === 0 && Number.isFinite(v.duration) && v.duration > 0) {
                                try {
                                  v.currentTime = Math.min(0.05, v.duration * 0.05);
                                } catch {
                                  // Ignore seek errors on unbuffered streams
                                }
                              }
                            }}
                            onError={() =>
                              handleComposerMediaError(att, () =>
                                setFailedVideoThumbIds((prev) =>
                                  prev[att.id] ? prev : { ...prev, [att.id]: true },
                                ),
                              )
                            }
                          />
                        ) : (
                          <span
                            style={{
                              width: "100%",
                              height: "100%",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              color: "rgba(248, 250, 252, 0.72)",
                            }}
                          >
                            <Film size={18} />
                          </span>
                        )}

                        {status === "ready" && (
                          <span className="nous-composer-video-play-badge" aria-hidden="true">
                            <Play size={11} style={{ marginLeft: 1 }} />
                          </span>
                        )}

                        {status === "uploading" && (
                          <span
                            className="nous-composer-thumb-uploading"
                            data-testid="composer-video-uploading-ring"
                            aria-label="正在上传视频"
                          >
                            <Loader2 size={15} className="animate-spin" />
                            {progressText && (
                              <span
                                className="mono"
                                data-testid="composer-upload-progress"
                                style={{ fontSize: 9.5, fontWeight: 600 }}
                              >
                                {progressText}
                              </span>
                            )}
                            <span className="nous-composer-upload-progress-track" aria-hidden="true">
                              <span
                                className="nous-composer-upload-progress-fill"
                                data-indeterminate={att.uploadStage === "reading" ? "true" : "false"}
                                style={{
                                  width:
                                    att.uploadStage === "reading"
                                      ? "34%"
                                      : `${Math.min(100, Math.max(4, att.uploadProgressPct ?? 0))}%`,
                                }}
                              />
                            </span>
                          </span>
                        )}

                        <span className="nous-composer-video-scrim">
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              minWidth: 0,
                              flex: 1,
                              textAlign: "left",
                            }}
                          >
                            {att.label}
                          </span>
                          {sizeShort && (
                            <span className="mono" style={{ opacity: 0.78, flexShrink: 0, fontSize: 9 }}>
                              {sizeShort}
                            </span>
                          )}
                        </span>
                      </button>

                      {status === "error" && onRetryAttachment && (
                        <button
                          type="button"
                          className="nous-composer-thumb-error-bar"
                          data-testid="composer-attachment-retry-btn"
                          title={att.errorMessage || "上传失败，点击重试"}
                          aria-label={`重试上传 ${att.label}`}
                          onClick={() => onRetryAttachment(att.id)}
                        >
                          <RotateCcw size={13} />
                          <span>重试</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className="nous-composer-thumb-remove"
                        data-testid="composer-attachment-remove-btn"
                        onClick={() => onRemoveAttachment(att.id)}
                        aria-label={status === "uploading" ? `取消上传 ${att.label}` : `移除附件 ${att.label}`}
                        title={status === "uploading" ? "取消上传" : "移除附件"}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  );
                }

                return (
                  <div
                    key={att.id}
                    className="nous-composer-file-chip"
                    data-testid="composer-file-chip"
                    data-attachment-id={att.id}
                    data-attachment-kind="file"
                    data-upload-status={status}
                    title={att.errorMessage || att.localPath || att.label}
                  >
                    {status === "uploading" ? (
                      <Loader2 size={12} className="animate-spin" style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                    ) : (
                      <Paperclip size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    )}

                    <span
                      style={{
                        maxWidth: status === "uploading" ? 132 : 168,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {att.label}
                    </span>

                    {status === "uploading" && progressText && (
                      <span
                        className="mono nous-composer-upload-meta"
                        data-testid="composer-upload-progress"
                      >
                        {progressText}
                      </span>
                    )}

                    {status === "error" && onRetryAttachment && (
                      <button
                        type="button"
                        data-testid="composer-attachment-retry-btn"
                        onClick={() => onRetryAttachment(att.id)}
                        aria-label={`重试上传 ${att.label}`}
                        title={att.errorMessage || "上传失败，点击重试"}
                        style={{
                          border: "none",
                          background: "transparent",
                          padding: 0,
                          cursor: "pointer",
                          color: "var(--status-danger)",
                          display: "inline-flex",
                        }}
                      >
                        <RotateCcw size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="composer-attachment-remove-btn"
                      onClick={() => onRemoveAttachment(att.id)}
                      aria-label={status === "uploading" ? `取消上传 ${att.label}` : `移除附件 ${att.label}`}
                      title={status === "uploading" ? "取消上传" : "移除附件"}
                      style={{
                        border: "none",
                        background: "transparent",
                        padding: 0,
                        cursor: "pointer",
                        color: "var(--text-muted)",
                        display: "inline-flex",
                        flexShrink: 0,
                      }}
                    >
                      <X size={12} />
                    </button>

                    {status === "uploading" && (
                      <span className="nous-composer-upload-progress-track" aria-hidden="true">
                        <span
                          className="nous-composer-upload-progress-fill"
                          data-indeterminate={att.uploadStage === "reading" ? "true" : "false"}
                          style={{
                            width:
                              att.uploadStage === "reading"
                                ? "34%"
                                : `${Math.min(100, Math.max(4, att.uploadProgressPct ?? 0))}%`,
                          }}
                        />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Voice Dictation Live Interim Pill or Calm Error Notice (never auto-submits) */}
          {(voice.isListening || voice.interimTranscript) && (
            <div
              data-testid="composer-voice-interim-pill"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "5px 9px",
                marginBottom: 6,
                borderRadius: "var(--radius-sm)",
                background: "color-mix(in srgb, var(--accent-primary) 10%, var(--bg-subtle))",
                border: "1px solid color-mix(in srgb, var(--accent-primary) 30%, var(--border-hairline))",
                fontSize: 12,
                color: "var(--text-primary)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                <span
                  className="status-dot running"
                  style={{ width: 7, height: 7, flexShrink: 0 }}
                  aria-hidden="true"
                />
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    color: voice.interimTranscript ? "var(--text-primary)" : "var(--text-muted)",
                  }}
                >
                  {voice.interimTranscript || "正在聆听语音（识别结果将插入光标处，不会自动发送）…"}
                </span>
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  data-testid="composer-voice-lang-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs mono"
                  style={{ height: 20, padding: "0 6px", fontSize: 10.5 }}
                  onClick={voice.toggleLang}
                  title="切换听写语言（中文 / English）"
                  aria-label="切换听写语言"
                >
                  {voice.lang === "zh-CN" ? "中" : "EN"}
                </button>
                <button
                  type="button"
                  data-testid="composer-voice-stop-btn"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 20, padding: "0 6px", fontSize: 10.5 }}
                  onClick={voice.stop}
                >
                  停止
                </button>
              </span>
            </div>
          )}

          {!voice.isListening && voice.error && (
            <div
              data-testid="composer-voice-error-pill"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "4px 9px",
                marginBottom: 6,
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-subtle)",
                border: "1px solid var(--border-hairline)",
                fontSize: 11.5,
                color: "var(--text-muted)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                <MicOff size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {getVoiceDictationErrorMessage(voice.error)}
                </span>
              </span>
              <button
                type="button"
                className="nous-icon-btn"
                style={{ width: 18, height: 18, minWidth: 18, minHeight: 18 }}
                onClick={voice.clearError}
                aria-label="关闭语音提示"
              >
                <X size={11} />
              </button>
            </div>
          )}

          {/* Highlighted Removable Native Command Prefix Chip + Uncontrolled Textarea */}
          <div style={{ display: "flex", alignItems: "flex-start", gap: 7, minWidth: 0 }}>
            {resolvedActiveNativeCommand && (
              <span
                className="nous-composer-native-cmd-chip mono"
                data-testid="composer-native-command-chip"
                data-command-name={resolvedActiveNativeCommand.name}
                title={resolvedActiveNativeCommand.description || `/${resolvedActiveNativeCommand.name}`}
              >
                <span>⚡ /{resolvedActiveNativeCommand.name}</span>
                <button
                  type="button"
                  className="nous-composer-native-cmd-chip-dismiss"
                  data-testid="composer-native-command-chip-dismiss"
                  aria-label={`移除指令 /${resolvedActiveNativeCommand.name}`}
                  title="移除前缀指令（空输入框按 Backspace 亦可删除）"
                  onClick={() => {
                    setResolvedActiveNativeCommand(null);
                    textareaRef.current?.focus();
                  }}
                >
                  <X size={11} />
                </button>
              </span>
            )}

          {/* Uncontrolled textarea keeps native macOS WKWebView Cmd+Z undo stack intact (P1-02) */}
          <textarea
            ref={textareaRef}
            id={isSecondaryPane ? `turn-prompt-input-${session.id}` : "turn-prompt-input"}
            data-composer-session-id={session.id}
            rows={1}
            defaultValue=""
            disabled={isViewingOlderSegment}
            onChange={(e) => {
              setPromptState(e.target.value);
              setCaretPos(e.target.selectionStart ?? e.target.value.length);
              syncTextareaHeight();
            }}
            onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onPaste={onPaste}
            {...composerIme.compositionProps}
            onKeyDown={(e) => {
              if (composerIme.isImeEnterOrComposing(e)) return;

              // Shift+Tab cycles cleanly between default <-> plan mode when provider supports Plan mode
              if (
                e.key === "Tab" &&
                e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !isViewingOlderSegment &&
                hasPlanMode &&
                onTogglePlanMode
              ) {
                e.preventDefault();
                void onTogglePlanMode();
                return;
              }

              // Single Backspace at caret 0 removes active native prefix chip cleanly
              if (
                e.key === "Backspace" &&
                resolvedActiveNativeCommand &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !e.shiftKey
              ) {
                const el = textareaRef.current;
                const selStart = el?.selectionStart ?? 0;
                const selEnd = el?.selectionEnd ?? 0;
                if (selStart === 0 && selEnd === 0) {
                  e.preventDefault();
                  setResolvedActiveNativeCommand(null);
                  return;
                }
              }

              // Empty-composer ArrowUp quick-edits the latest user turn (Slack / Discord muscle memory)
              const currentValue = textareaRef.current?.value ?? prompt;
              if (
                e.key === "ArrowUp" &&
                !currentValue &&
                !isViewingOlderSegment &&
                !isRunning &&
                !rollbackEdit &&
                !showSlashHints &&
                !showMentionMenu &&
                onQuickEditLastTurn
              ) {
                e.preventDefault();
                onQuickEditLastTurn();
                return;
              }

              if (e.key === "Escape" && rollbackEdit && !showSlashHints && !showMentionMenu) {
                e.preventDefault();
                onCancelRollbackEdit?.();
                return;
              }

              if (showMentionMenu) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionActiveIdx((i) => (i + 1) % matchedMentionItems.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionActiveIdx(
                    (i) => (i - 1 + matchedMentionItems.length) % matchedMentionItems.length,
                  );
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (activeMentionRange) setDismissedMentionStart(activeMentionRange.start);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const picked = matchedMentionItems[mentionActiveIdx] ?? matchedMentionItems[0];
                  if (picked) handleSelectMention(picked);
                  return;
                }
              }

              if (showUnifiedSlashPicker && !templatePopoverOpen && slashPickerEntries.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashActiveIdx((i) => (i + 1) % slashPickerEntries.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashActiveIdx(
                    (i) => (i - 1 + slashPickerEntries.length) % slashPickerEntries.length,
                  );
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (activeSlashRange) setDismissedSlashKey(`${activeSlashRange.start}:${prompt}`);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const picked = slashPickerEntries[slashActiveIdx] ?? slashPickerEntries[0];
                  if (picked) {
                    if (e.key === "Tab" && picked.kind === "command") {
                      setPromptProgrammatically(picked.cmd);
                    } else {
                      handleSelectSlashEntry(picked);
                    }
                  }
                  return;
                }
              }

              // Alt+Enter triggers immediate live steer while a turn is running (bypassing queue mode)
              if (
                e.altKey &&
                e.key === "Enter" &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.shiftKey &&
                isRunning &&
                !isRollbackEdit &&
                !isViewingOlderSegment &&
                canSendCurrentPrompt
              ) {
                e.preventDefault();
                void onSendOrSteer({ forceSteer: true });
                return;
              }

              if (shouldTriggerComposerSend(e, activeSendShortcut)) {
                e.preventDefault();
                void onSendOrSteer();
              }
            }}
            placeholder={
              isViewingOlderSegment
                ? "当前为只读历史分段，请点击上方「回到最新段」继续对话..."
                : resolvedActiveNativeCommand
                  ? resolvedActiveNativeCommand.inputHint
                    ? suppressDesktopShortcutHints
                      ? resolvedActiveNativeCommand.inputHint
                      : `${resolvedActiveNativeCommand.inputHint}（${shortcutLabels.hintText}）`
                    : suppressDesktopShortcutHints
                      ? `输入 /${resolvedActiveNativeCommand.name} 参数或目标说明...`
                      : `输入 /${resolvedActiveNativeCommand.name} 参数或目标说明（${shortcutLabels.hintText}）...`
                  : rollbackEdit
                    ? suppressDesktopShortcutHints
                      ? `编辑第 ${rollbackEdit.turnIndex} 轮指令 · 支持删改附件或重新发送...`
                      : `编辑第 ${rollbackEdit.turnIndex} 轮指令 · 支持删改附件、粘贴截图或拖拽文件（${shortcutLabels.hintText}，Esc 取消）...`
                    : session.status === "awaiting_approval"
                      ? "等待高危操作审批中 · 可在上方审批、点击停止或输入实时纠偏..."
                      : isRunning
                        ? effectiveBusySendMode === "queue"
                          ? suppressDesktopShortcutHints
                            ? "任务运行中 · 输入内容加入待发队列..."
                            : `任务运行中 · ${shortcutLabels.sendComboLabel} 排队发送，Alt+Enter 立即中途插话纠偏...`
                          : suppressDesktopShortcutHints
                            ? "任务运行中 · 输入内容即时插话纠偏..."
                            : `任务运行中 · 输入内容按 ${shortcutLabels.sendComboLabel} 或 Alt+Enter 可直接中途插话纠偏 (Live Steer)...`
                        : suppressDesktopShortcutHints
                          ? "输入指令，或输入 / 唤起原生指令与模板..."
                          : `输入指令、/ 唤起原生指令或 ${pasteShortcutLabel} 粘贴截图（${shortcutLabels.hintText}）...`
            }
            style={{
              width: "100%",
              flex: 1,
              minWidth: 0,
              display: "block",
              boxSizing: "border-box",
              padding: 0,
              margin: 0,
              border: "none",
              outline: "none",
              resize: "none",
              background: "transparent",
              color: "var(--text-primary)",
              fontFamily: "inherit",
              fontSize: 14,
              lineHeight: 1.55,
              minHeight: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
              maxHeight: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
            }}
          />
          </div>

          {/* Streamlined 2-Group Bottom Toolbar: Left controls | Right voice + stop/send */}
          <div className="nous-composer-toolbar">
            <div className="nous-composer-left">
              {/* Group 1a: Unified `+` 2-Item Dropdown Menu (Upload Files/Screenshots + Commands & Templates) */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void onUploadFiles(e.target.files);
                    e.target.value = "";
                  }
                }}
              />
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    ref={plusTriggerBtnRef}
                    type="button"
                    data-testid="composer-attach-btn"
                    className="nous-composer-icon-btn nous-touch-target"
                    data-active={templatePopoverOpen ? "true" : "false"}
                    disabled={isViewingOlderSegment}
                    title={
                      suppressDesktopShortcutHints
                        ? "上传文件/截图或打开指令与模板"
                        : `上传文件/截图或打开指令与模板（支持 ${pasteShortcutLabel} 粘贴与 / 唤起）`
                    }
                    aria-label="添加附件或打开指令与提示词模板"
                  >
                    <Plus size={14} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    className="radix-menu"
                    data-testid="composer-plus-menu"
                    side="top"
                    align="start"
                    sideOffset={6}
                    onCloseAutoFocus={(e) => e.preventDefault()}
                  >
                    <DropdownMenu.Item
                      data-testid="composer-menu-upload-btn"
                      className="radix-menu-item"
                      onSelect={() => fileInputRef.current?.click()}
                    >
                      <Paperclip size={13} />
                      <span>上传文件 / 截图</span>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      data-testid="composer-menu-templates-btn"
                      className="radix-menu-item"
                      onSelect={() => {
                        setTemplatePopoverOpen(true);
                        setTemplatePopoverQuery("");
                      }}
                    >
                      <Sparkles size={13} />
                      <span>指令与提示词模板 (/)</span>
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              {/* Group 1b: Merged `Provider · Model · Effort` Pill (strictly masked during unrevealed Blind Mode) */}
              {blindRaceAlias ? (
                <span
                  data-testid="composer-blind-locked-badge"
                  className="nous-composer-pill nous-composer-blind-pill"
                  title="盲测模式下已锁定并隐藏模型与推理强度，揭晓后可查看"
                >
                  <EyeOff size={13} />
                  <span>盲测中 · {blindRaceAlias}</span>
                </span>
              ) : (
                <Popover.Root open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      data-testid="composer-model-effort-trigger"
                      data-provider={session.provider}
                      data-model={session.model}
                      data-supports-effort={activeSessionEffortState.supportsEffort ? "true" : "false"}
                      data-open={modelMenuOpen ? "true" : "false"}
                      className="nous-composer-pill nous-composer-model-pill"
                      aria-label={
                        activeSessionEffortState.supportsEffort
                          ? `切换 Provider、模型与推理强度 (${providerShortBadge} · ${friendlyModelLabel} · ${displayedSessionEffort})`
                          : `切换 Provider 与模型 (${providerShortBadge} · ${friendlyModelLabel})`
                      }
                    >
                      <span
                        data-testid="composer-provider-badge"
                        className="nous-composer-provider-badge"
                      >
                        {providerShortBadge}
                      </span>
                      <span className="nous-composer-pill-sep nous-composer-provider-sep" aria-hidden="true">·</span>
                      <span className="nous-composer-model-label">
                        {friendlyModelLabel}
                      </span>
                      {activeSessionEffortState.supportsEffort && (
                        <>
                          <span className="nous-composer-pill-sep nous-composer-effort-sep" aria-hidden="true">·</span>
                          <span className="nous-composer-effort-label">{displayedSessionEffort}</span>
                        </>
                      )}
                      {activeExtraConfigBadge && (
                        <span
                          data-testid="composer-extra-config-active-badge"
                          aria-label="已开启 Provider 扩展配置项"
                          className="nous-composer-extra-badge"
                        >
                          ⚡
                        </span>
                      )}
                      <ChevronDown size={12} className="nous-composer-pill-chevron" />
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      className="nous-model-popover"
                      data-testid="composer-model-effort-menu"
                      side="top"
                      align="start"
                      sideOffset={8}
                      collisionPadding={12}
                      onOpenAutoFocus={(e) => e.preventDefault()}
                    >
                      {/* Zone 1: Pinned Top Header (Provider Switcher Tabs + Cross-CLI Hint + Search) */}
                      <div className="nous-model-popover-header">
                        {effectiveProviderGroups.length > 1 ? (
                          <div
                            className="nous-provider-tab-bar"
                            data-testid="composer-provider-tabs"
                            role="tablist"
                            aria-label="切换 Provider"
                          >
                            {effectiveProviderGroups.map((group) => {
                              const isTabSelected =
                                normalizeProviderKey(group.providerId) ===
                                normalizeProviderKey(activeTabProviderId);
                              return (
                                <button
                                  key={group.providerId}
                                  type="button"
                                  role="tab"
                                  aria-selected={isTabSelected}
                                  data-testid={`composer-provider-tab-${group.providerId}`}
                                  data-active={isTabSelected ? "true" : "false"}
                                  data-current-provider={group.isCurrent ? "true" : "false"}
                                  className="nous-provider-tab-pill"
                                  onClick={() => {
                                    setSelectedProviderTab(group.providerId);
                                    setModelSearchQuery("");
                                  }}
                                >
                                  {group.isCurrent && (
                                    <span className="nous-provider-tab-dot" aria-hidden="true" />
                                  )}
                                  <span>{formatProviderShortBadge(group.providerId)}</span>
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="nous-model-popover-single-head">
                            <span className="nous-provider-tab-dot" aria-hidden="true" />
                            <span>{activeTabGroup?.providerLabel ?? providerShortBadge}</span>
                          </div>
                        )}

                        {isCrossProviderPreview && !modelSearchQuery.trim() && (
                          <div
                            className="nous-cross-cli-banner"
                            data-testid="composer-cross-cli-hint"
                          >
                            <Zap size={11.5} style={{ flexShrink: 0 }} />
                            <span>跨 CLI 交接 · 下轮自动交接上下文</span>
                          </div>
                        )}

                        <div className="nous-model-search-wrap">
                          <Search size={12.5} className="nous-model-search-icon" />
                          <input
                            type="text"
                            data-testid="composer-model-search-input"
                            className="nous-model-search-input"
                            value={modelSearchQuery}
                            onChange={(e) => setModelSearchQuery(e.target.value)}
                            placeholder="搜索模型名称或 ID..."
                            aria-label="搜索模型名称或 ID"
                          />
                          {modelSearchQuery && (
                            <button
                              type="button"
                              className="nous-model-search-clear"
                              aria-label="清空搜索"
                              onClick={() => setModelSearchQuery("")}
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Zone 2: Dedicated Scrollable Middle Model List */}
                      <div
                        className="nous-model-popover-list"
                        data-testid="composer-model-list"
                        role="listbox"
                        aria-label="可用模型列表"
                      >
                        {pinnedFavoriteModels.length > 0 && (
                          <div
                            data-testid="composer-favorite-models-group"
                            className="nous-model-provider-group"
                          >
                            <div className="nous-model-group-heading">
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                <Star size={10.5} fill="currentColor" color="var(--status-warn)" />
                                <span>已置顶收藏</span>
                              </span>
                            </div>
                            {pinnedFavoriteModels.map(({ group, model: m, key: favKey }) => {
                              const targetProv = m.provider ?? group.providerId;
                              const isSelected =
                                normalizeProviderKey(targetProv) ===
                                  normalizeProviderKey(session.provider) &&
                                m.id === session.model;
                              const ctxBadge = formatContextWindowBadge(m.contextWindowTokens);
                              const isCrossClick =
                                normalizeProviderKey(targetProv) !==
                                normalizeProviderKey(session.provider);
                              return (
                                <div key={`fav:${favKey}`} className="nous-model-option-row">
                                  <button
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    data-testid={`composer-favorite-option-${targetProv}:${m.id}`}
                                    data-selected={isSelected ? "true" : "false"}
                                    className="nous-model-option"
                                    onClick={() => {
                                      const pendingEff = isCrossClick
                                        ? pendingEffortByProvider[targetProv]
                                        : undefined;
                                      const targetAdvertised =
                                        m.supportedEfforts !== undefined
                                          ? m.supportedEfforts
                                          : group.availableEfforts;
                                      const reconciledEff = pendingEff
                                        ? reconcileEffortForProvider(
                                            pendingEff,
                                            targetProv,
                                            targetAdvertised,
                                          )
                                        : undefined;
                                      setModelMenuOpen(false);
                                      void onSwitchModel(m.id, reconciledEff, targetProv);
                                    }}
                                  >
                                    <span className="nous-model-option-main">
                                      <span className="nous-model-option-label">{m.label}</span>
                                      <span className="nous-model-option-id mono">
                                        {formatProviderShortBadge(targetProv)} · {m.id}
                                      </span>
                                    </span>
                                    <span className="nous-model-option-meta">
                                      {ctxBadge && (
                                        <span className="nous-model-ctx-badge">{ctxBadge}</span>
                                      )}
                                      {isSelected && (
                                        <Check
                                          size={13}
                                          color="var(--accent-primary)"
                                          style={{ flexShrink: 0 }}
                                        />
                                      )}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="nous-model-star-btn"
                                    data-pinned="true"
                                    aria-label={`取消置顶收藏 ${m.label}`}
                                    title="取消置顶收藏"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleToggleFavoriteModel(targetProv, m.id);
                                    }}
                                  >
                                    <Star size={12} fill="currentColor" />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {visibleModelGroups.length === 0 ? (
                          <div className="nous-model-empty-state" data-testid="composer-model-empty">
                            <span>未找到匹配「{modelSearchQuery.trim()}」的模型</span>
                          </div>
                        ) : (
                          visibleModelGroups.map((group) => {
                            const showGroupHeader =
                              Boolean(modelSearchQuery.trim()) || visibleModelGroups.length > 1;
                            return (
                              <div
                                key={group.providerId}
                                data-testid={`composer-provider-group-${group.providerId}`}
                                className="nous-model-provider-group"
                              >
                                {showGroupHeader && (
                                  <div className="nous-model-group-heading">
                                    <span>
                                      {group.isCurrent
                                        ? `当前 · ${formatProviderShortBadge(group.providerId)}`
                                        : group.providerLabel}
                                    </span>
                                    {!group.isCurrent && (
                                      <span className="nous-model-group-tag">跨 CLI 交接</span>
                                    )}
                                  </div>
                                )}
                                {group.models.map((m) => {
                                  const targetProv = m.provider ?? group.providerId;
                                  const isSelected =
                                    normalizeProviderKey(targetProv) ===
                                      normalizeProviderKey(session.provider) &&
                                    m.id === session.model;
                                  const isPinned = favoriteModelKeySet.has(
                                    makeFavoriteModelKey(targetProv, m.id),
                                  );
                                  const ctxBadge = formatContextWindowBadge(m.contextWindowTokens);
                                  const showSubtitle = shouldShowModelIdSubtitle(m.id, m.label);
                                  const isCrossClick =
                                    normalizeProviderKey(targetProv) !==
                                    normalizeProviderKey(session.provider);
                                  return (
                                    <div key={`${targetProv}:${m.id}`} className="nous-model-option-row">
                                      <button
                                        type="button"
                                        role="option"
                                        aria-selected={isSelected}
                                        data-testid={`composer-model-option-${targetProv}:${m.id}`}
                                        data-selected={isSelected ? "true" : "false"}
                                        className="nous-model-option"
                                        onClick={() => {
                                          const pendingEff = isCrossClick
                                            ? pendingEffortByProvider[targetProv]
                                            : undefined;
                                          const targetAdvertised =
                                            m.supportedEfforts !== undefined
                                              ? m.supportedEfforts
                                              : group.availableEfforts;
                                          const reconciledEff = pendingEff
                                            ? reconcileEffortForProvider(
                                                pendingEff,
                                                targetProv,
                                                targetAdvertised,
                                              )
                                            : undefined;
                                          setModelMenuOpen(false);
                                          void onSwitchModel(m.id, reconciledEff, targetProv);
                                        }}
                                      >
                                        <span className="nous-model-option-main">
                                          <span className="nous-model-option-label">{m.label}</span>
                                          {showSubtitle && (
                                            <span className="nous-model-option-id mono">{m.id}</span>
                                          )}
                                        </span>
                                        <span className="nous-model-option-meta">
                                          {ctxBadge && (
                                            <span className="nous-model-ctx-badge">{ctxBadge}</span>
                                          )}
                                          {isSelected && (
                                            <Check
                                              size={13}
                                              color="var(--accent-primary)"
                                              style={{ flexShrink: 0 }}
                                            />
                                          )}
                                        </span>
                                      </button>
                                      <button
                                        type="button"
                                        data-testid={`composer-model-star-${targetProv}:${m.id}`}
                                        data-pinned={isPinned ? "true" : "false"}
                                        className="nous-model-star-btn"
                                        aria-label={isPinned ? `取消置顶收藏 ${m.label}` : `置顶收藏 ${m.label}`}
                                        title={isPinned ? "取消置顶收藏" : "置顶收藏到列表顶部"}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleToggleFavoriteModel(targetProv, m.id);
                                        }}
                                      >
                                        <Star size={12} fill={isPinned ? "currentColor" : "none"} />
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Zone 3: Pinned Bottom Footer (Adaptive Effort Bar + Extra Config + Custom Model + Uninstalled Hint) */}
                      <div className="nous-model-popover-footer">
                        <div className="nous-model-effort-section">
                          <div className="nous-model-effort-head">
                            <span>推理强度 (Effort)</span>
                            {isCrossProviderPreview && activeTabEffortState.supportsEffort && (
                              <span className="nous-model-effort-target-tag">
                                {formatProviderShortBadge(activeTabProviderId)} · 选模型后生效
                              </span>
                            )}
                          </div>
                          {activeTabEffortState.supportsEffort && activeTabEffortChoices.length > 0 ? (
                            <div
                              className="nous-composer-effort-grid"
                              data-testid="composer-effort-bar"
                              role="radiogroup"
                              aria-label="推理强度"
                            >
                              {activeTabEffortChoices.map((eff) => {
                                const isEffActive = eff === activeTabEffortValue;
                                return (
                                  <button
                                    key={eff}
                                    type="button"
                                    role="radio"
                                    aria-checked={isEffActive}
                                    data-testid={`composer-effort-btn-${eff}`}
                                    className="nous-composer-effort-btn"
                                    data-active={isEffActive ? "true" : "false"}
                                    onClick={() => {
                                      if (isCrossProviderPreview) {
                                        setPendingEffortByProvider((prev) => ({
                                          ...prev,
                                          [activeTabProviderId]: eff,
                                        }));
                                      } else {
                                        void onSwitchModel(session.model, eff, session.provider);
                                      }
                                    }}
                                  >
                                    {eff}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <div
                              className="nous-composer-effort-unsupported"
                              data-testid="composer-effort-unsupported"
                            >
                              {activeTabEffortState.unsupportedReason === "model"
                                ? "当前模型不支持调节推理深度"
                                : "该 CLI 暂不支持调节推理深度"}
                            </div>
                          )}
                        </div>

                        {!isCrossProviderPreview && extraConfigOptions.length > 0 && (
                          <div
                            data-testid="composer-extra-config-section"
                            className="nous-model-extra-section"
                          >
                            {extraConfigOptions.map((opt) => (
                              <div key={opt.id} data-testid={`composer-extra-config-row-${opt.id}`}>
                                <div
                                  className="nous-model-effort-head"
                                  title={opt.description ?? undefined}
                                >
                                  <span>{opt.name}</span>
                                  {opt.description && (
                                    <span className="nous-model-extra-desc">{opt.description}</span>
                                  )}
                                </div>
                                <div className="nous-composer-extra-config-grid">
                                  {opt.options.map((choice) => {
                                    const isActive = choice.value === opt.currentValue;
                                    return (
                                      <button
                                        key={choice.value}
                                        type="button"
                                        disabled={switchingConfigId === opt.id}
                                        data-testid={`composer-extra-config-${opt.id}-${choice.value}`}
                                        data-active={isActive ? "true" : "false"}
                                        className="nous-composer-extra-config-btn"
                                        title={choice.description ?? choice.name}
                                        onClick={() => void onSetConfigOption?.(opt.id, choice.value)}
                                      >
                                        {choice.name}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}

                        <div className="nous-model-custom-section">
                          {!customModelOpen ? (
                            <button
                              type="button"
                              data-testid="composer-custom-model-toggle"
                              className="nous-model-footer-link"
                              onClick={() => {
                                setCustomModelInput("");
                                setCustomModelOpen(true);
                              }}
                            >
                              <Plus size={12} />
                              <span>
                                自定义 {formatProviderShortBadge(activeTabProviderId)} 模型 ID…
                              </span>
                            </button>
                          ) : (
                            <div className="nous-model-custom-row">
                              <input
                                ref={customModelInputRef}
                                data-testid="composer-custom-model-input"
                                className="ui-input mono nous-model-custom-input"
                                value={customModelInput}
                                onChange={(e) => setCustomModelInput(e.target.value)}
                                {...customModelIme.compositionProps}
                                onKeyDown={(e) => {
                                  if (customModelIme.isImeEnterOrComposing(e)) return;
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    handleSubmitCustomModel();
                                  } else if (e.key === "Escape") {
                                    e.stopPropagation();
                                    setCustomModelOpen(false);
                                  }
                                }}
                                placeholder={`输入 ${formatProviderShortBadge(activeTabProviderId)} 模型 ID，回车切换`}
                              />
                              <button
                                type="button"
                                data-testid="composer-custom-model-submit"
                                className="ui-btn ui-btn-primary ui-btn-xs"
                                disabled={!customModelInput.trim()}
                                onClick={handleSubmitCustomModel}
                              >
                                切换
                              </button>
                            </div>
                          )}
                        </div>

                        {uninstalledProviders.length > 0 && (
                          <div className="nous-model-uninstalled-section">
                            <button
                              type="button"
                              data-testid="composer-uninstalled-providers-toggle"
                              aria-expanded={uninstalledExpanded}
                              className="nous-model-uninstalled-toggle"
                              onClick={() => setUninstalledExpanded((v) => !v)}
                            >
                              <span>还有 {uninstalledProviders.length} 个 CLI 未安装适配器</span>
                              <ChevronDown
                                size={11.5}
                                style={{
                                  transform: uninstalledExpanded ? "rotate(180deg)" : undefined,
                                  transition: "transform 140ms ease",
                                }}
                              />
                            </button>
                            {uninstalledExpanded && (
                              <div
                                className="nous-model-uninstalled-body"
                                data-testid="composer-uninstalled-providers-list"
                              >
                                <div className="nous-model-uninstalled-pills">
                                  {uninstalledProviders.map((item) => (
                                    <span
                                      key={item.providerId}
                                      className="nous-model-uninstalled-chip"
                                      title={item.providerLabel}
                                    >
                                      {item.shortBadge}
                                    </span>
                                  ))}
                                </div>
                                <div className="nous-model-uninstalled-cmd">
                                  <Terminal size={11} style={{ flexShrink: 0 }} />
                                  <span>
                                    运行 <code className="mono">nous doctor --sync</code> 安装或检测适配器
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              )}

              {/* Optional secondary dropdown ONLY when provider advertises orthogonal custom workflow modes */}
              {customWorkflowModes.length > 0 && (
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      data-testid="composer-custom-mode-trigger"
                      data-mode-id={activeCustomMode?.id ?? ""}
                      data-active={activeCustomMode ? "true" : "false"}
                      disabled={switchingMode || isViewingOlderSegment}
                      className="nous-composer-pill"
                      title={
                        activeCustomMode
                          ? `自定义工作流模式：${activeCustomMode.name}`
                          : `切换 ${providerShortBadge} 自定义工作流模式`
                      }
                    >
                      <span>{activeCustomMode?.name ?? "工作流"}</span>
                      <ChevronDown size={12} className="nous-composer-pill-chevron" />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      className="radix-menu"
                      data-testid="composer-custom-mode-menu"
                      side="top"
                      align="start"
                      sideOffset={6}
                      style={{ minWidth: 220 }}
                    >
                      <div style={{ padding: "4px 8px 2px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
                        自定义工作流模式 ({providerShortBadge})
                      </div>
                      {customWorkflowModes.map((m) => {
                        const isSelected = activeCustomMode?.id === m.id;
                        const blockedByL0 = permissionLevel === "L0" && m.requiresWritePermission;
                        return (
                          <DropdownMenu.Item
                            key={m.id}
                            disabled={blockedByL0}
                            data-testid={`composer-custom-mode-option-${m.id}`}
                            data-blocked-l0={blockedByL0 ? "true" : "false"}
                            className="radix-menu-item"
                            style={{
                              alignItems: "flex-start",
                              gap: 8,
                              ...(blockedByL0 ? { opacity: 0.45, cursor: "not-allowed" } : {}),
                            }}
                            onSelect={() => {
                              if (!blockedByL0 && !isSelected) {
                                void onSetMode?.(m.id);
                              }
                            }}
                          >
                            <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: 1 }}>
                              <span style={{ fontWeight: isSelected ? 600 : 500, fontSize: 12 }}>
                                {m.name}
                              </span>
                              {blockedByL0 ? (
                                <span style={{ fontSize: 10.5, color: "var(--status-warn)" }}>
                                  受 L0 只读策略限制
                                </span>
                              ) : m.description ? (
                                <span style={{ fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "normal", lineHeight: 1.35 }}>
                                  {m.description}
                                </span>
                              ) : null}
                            </span>
                            {isSelected && <Check size={12} color="var(--accent-primary)" style={{ marginTop: 2, flexShrink: 0 }} />}
                          </DropdownMenu.Item>
                        );
                      })}
                      {activeCustomMode && (
                        <DropdownMenu.Item
                          data-testid="composer-custom-mode-exit"
                          className="radix-menu-item"
                          style={{
                            marginTop: 4,
                            borderTop: "1px solid var(--border-hairline)",
                            color: "var(--text-muted)",
                            fontSize: 11.5,
                          }}
                          onSelect={() => void onSetMode?.(defaultFallbackModeId)}
                        >
                          <span>退出 {activeCustomMode.name} 模式</span>
                        </DropdownMenu.Item>
                      )}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              )}

              {/* Group 1c: Clear Shield Permission Pill */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    data-testid="composer-permission-trigger"
                    className="nous-composer-pill"
                    title={permissionTooltip}
                  >
                    <Shield
                      size={13}
                      color={
                        session.status === "awaiting_approval"
                          ? "var(--status-warn)"
                          : permissionLevel === "L0"
                            ? "var(--text-muted)"
                            : "var(--accent-teal)"
                      }
                      style={{ flexShrink: 0 }}
                    />
                    <span className="nous-composer-permission-label">
                      <span>{permissionCode}</span>
                      <span className="nous-composer-permission-desc"> {permissionDesc}</span>
                    </span>
                    <ChevronDown size={12} className="nous-composer-pill-chevron" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                    {(
                      [
                        ["L0", "L0 只读 · 禁止写文件与执行命令"],
                        ["L1", "L1 自动 · 常规读写自动放行，L2 高危需审批"],
                      ] as const
                    ).map(([lvl, label]) => {
                      const exceedsCeiling = PERMISSION_RANK[lvl] > botPermissionCeiling;
                      return (
                        <DropdownMenu.Item
                          key={lvl}
                          disabled={exceedsCeiling}
                          className="radix-menu-item"
                          style={exceedsCeiling ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                          onSelect={() => {
                            if (!exceedsCeiling) setPermissionLevel(lvl);
                          }}
                        >
                          <span>
                            {label}
                            {exceedsCeiling && (
                              <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginLeft: 6 }}>
                                (超出 Bot 上限 {botPermissionBadgeShortLabel})
                              </span>
                            )}
                          </span>
                          {lvl === permissionLevel && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      );
                    })}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            {/* Right Action Group: Voice Dictation + Stop + Primary Send / Split Busy Action Button */}
            <div
              className="nous-composer-actions"
              style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {/* Push-to-Talk Voice Dictation Mic Button (Alt+V) positioned directly left of Stop / Send */}
              <button
                type="button"
                data-testid="composer-voice-btn"
                data-listening={voice.isListening ? "true" : "false"}
                data-supported={voice.isSupported ? "true" : "false"}
                className="nous-composer-icon-btn nous-touch-target"
                disabled={isViewingOlderSegment}
                onClick={() => voice.toggle()}
                title={
                  !voice.isSupported
                    ? "当前浏览器不支持 Web Speech 语音听写（建议使用 Chrome / Edge / Safari）"
                    : voice.error === "permission-denied"
                      ? "麦克风权限被拒绝，请在浏览器设置中允许麦克风访问后重试"
                      : voice.isListening
                        ? `停止语音听写 (${voice.lang === "zh-CN" ? "中文" : "English"} · Alt+V)`
                        : `语音听写 (${voice.lang === "zh-CN" ? "中文" : "English"} · Alt+V)`
                }
                aria-label={
                  !voice.isSupported
                    ? "语音听写（当前浏览器不支持）"
                    : voice.isListening
                      ? "停止语音听写"
                      : "开始语音听写"
                }
                aria-pressed={voice.isListening}
                style={
                  !voice.isSupported && !voice.isListening
                    ? { color: "var(--text-faint)" }
                    : undefined
                }
              >
                {voice.isListening ? <Mic size={13.5} /> : voice.isSupported ? <Mic size={13.5} /> : <MicOff size={13} />}
              </button>

              {isRunning && (
                <button
                  type="button"
                  data-testid="composer-stop-btn"
                  className="ui-btn ui-btn-danger ui-btn-sm nous-touch-target nous-composer-stop-btn"
                  onClick={() => void onCancel()}
                  title="原子中止当前会话及子任务"
                >
                  <OctagonX size={13.5} />
                  <span>停止</span>
                </button>
              )}

              {isRunning && !isRollbackEdit && onChangeBusySendMode ? (
                <div
                  className="nous-composer-split-send"
                  data-testid="composer-busy-send-split"
                  data-mode={effectiveBusySendMode}
                  data-can-send={!isSendDisabled ? "true" : "false"}
                  role="group"
                  aria-label="运行中发送操作"
                >
                  <button
                    id={isSecondaryPane ? `send-turn-btn-${session.id}` : "send-turn-btn"}
                    data-composer-session-id={session.id}
                    type="button"
                    data-send-shortcut={activeSendShortcut}
                    data-busy-mode={effectiveBusySendMode}
                    className="ui-btn ui-btn-primary ui-btn-sm nous-touch-target nous-composer-split-send-main"
                    disabled={isSendDisabled}
                    onClick={() => void onSendOrSteer()}
                    title={
                      effectiveBusySendMode === "queue"
                        ? `加入待发队列 (${shortcutLabels.sendComboLabel}) · 当前轮次正常完成后自动按序发送`
                        : `插话纠偏 (${shortcutLabels.sendComboLabel}) · 立即注入当前运行轮次`
                    }
                    style={{ whiteSpace: "nowrap" }}
                  >
                    {effectiveBusySendMode === "queue" ? (
                      <ListPlus size={13.5} />
                    ) : (
                      <Zap size={13} />
                    )}
                    <span>{effectiveBusySendMode === "queue" ? "排队发送" : "插话纠偏"}</span>
                  </button>

                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        data-testid="composer-busy-mode-trigger"
                        data-mode={effectiveBusySendMode}
                        className="ui-btn ui-btn-primary ui-btn-sm nous-touch-target nous-composer-split-send-chevron"
                        disabled={isViewingOlderSegment}
                        aria-haspopup="menu"
                        aria-label={`切换运行中发送模式（当前：${effectiveBusySendMode === "queue" ? "排队发送" : "插话纠偏"}）`}
                        title="切换发送模式：排队发送 / 插话纠偏"
                      >
                        <ChevronDown size={12.5} />
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className="radix-menu nous-busy-mode-menu"
                        data-testid="composer-busy-mode-menu"
                        side="top"
                        align="end"
                        sideOffset={6}
                      >
                        <div style={{ padding: "4px 8px 2px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
                          运行中发送模式
                        </div>
                        <DropdownMenu.Item
                          data-testid="composer-busy-mode-queue"
                          data-active={effectiveBusySendMode === "queue" ? "true" : "false"}
                          className="radix-menu-item"
                          style={{ alignItems: "flex-start", gap: 8 }}
                          onSelect={() => onChangeBusySendMode("queue")}
                        >
                          <ListPlus size={13} style={{ marginTop: 2, flexShrink: 0, color: "var(--accent-primary)" }} />
                          <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: 1 }}>
                            <span style={{ fontWeight: effectiveBusySendMode === "queue" ? 600 : 500, fontSize: 12 }}>
                              排队发送
                            </span>
                            <span style={{ fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "normal", lineHeight: 1.35 }}>
                              不打断当前推理，本轮完成后自动按序发送
                            </span>
                          </span>
                          {effectiveBusySendMode === "queue" && (
                            <Check size={12} color="var(--accent-primary)" style={{ marginTop: 2, flexShrink: 0 }} />
                          )}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          data-testid="composer-busy-mode-steer"
                          data-active={effectiveBusySendMode === "steer" ? "true" : "false"}
                          className="radix-menu-item"
                          style={{ alignItems: "flex-start", gap: 8 }}
                          onSelect={() => onChangeBusySendMode("steer")}
                        >
                          <Zap size={13} style={{ marginTop: 2, flexShrink: 0, color: "var(--status-warn)" }} />
                          <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: 1 }}>
                            <span style={{ fontWeight: effectiveBusySendMode === "steer" ? 600 : 500, fontSize: 12 }}>
                              插话纠偏
                            </span>
                            <span style={{ fontSize: 10.5, color: "var(--text-muted)", whiteSpace: "normal", lineHeight: 1.35 }}>
                              立即注入当前运行轮次，调整执行方向
                            </span>
                          </span>
                          {effectiveBusySendMode === "steer" && (
                            <Check size={12} color="var(--accent-primary)" style={{ marginTop: 2, flexShrink: 0 }} />
                          )}
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              ) : (
                <button
                  id={isSecondaryPane ? `send-turn-btn-${session.id}` : "send-turn-btn"}
                  data-composer-session-id={session.id}
                  type="button"
                  data-send-shortcut={activeSendShortcut}
                  data-busy-mode={isRunning ? effectiveBusySendMode : "idle"}
                  className="ui-btn ui-btn-primary ui-btn-sm nous-touch-target nous-composer-send-btn"
                  disabled={isSendDisabled}
                  onClick={() => void onSendOrSteer()}
                  title={
                    isRollbackEdit
                      ? `回退并重发 (${shortcutLabels.sendComboLabel})`
                      : isRunning
                        ? effectiveBusySendMode === "queue"
                          ? `加入待发队列 (${shortcutLabels.sendComboLabel}) · 当前轮次正常完成后自动按序发送`
                          : `插话纠偏 (${shortcutLabels.sendComboLabel}) · 立即注入当前运行轮次`
                        : `发送 (${shortcutLabels.sendComboLabel} · ${shortcutLabels.newlineComboLabel} 换行)`
                  }
                  style={{ whiteSpace: "nowrap" }}
                >
                  {isRollbackEdit ? (
                    <RotateCcw size={13} />
                  ) : isRunning ? (
                    effectiveBusySendMode === "queue" ? (
                      <ListPlus size={13.5} />
                    ) : (
                      <Zap size={13} />
                    )
                  ) : (
                    <ArrowUp size={14} />
                  )}
                  <span>
                    {isRollbackEdit
                      ? "回退并重发"
                      : isRunning
                        ? effectiveBusySendMode === "queue"
                          ? "排队发送"
                          : "插话纠偏"
                        : "发送"}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Prompt Template Variables Fill Dialog */}
      <TemplateVariablesDialog
        template={activeTemplateForVars}
        onClose={() => {
          setActiveTemplateForVars(null);
          textareaRef.current?.focus();
        }}
        onInsert={(renderedText) => {
          setActiveTemplateForVars(null);
          insertTemplateBodyIntoComposer(renderedText, templateInsertContext);
        }}
      />

      {/* Pending Image Attachment Full-Screen Preview Lightbox */}
      <Dialog.Root
        open={Boolean(activeLightboxItem)}
        onOpenChange={(open) => {
          if (!open) {
            setLightboxId(null);
            setLightboxZoom(1);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay
            className="nous-lightbox-overlay"
            data-testid="composer-lightbox-overlay"
          />
          <Dialog.Content
            className="nous-lightbox-content"
            data-testid="composer-image-lightbox"
            aria-describedby={undefined}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setLightboxId(null);
                setLightboxZoom(1);
              }
            }}
          >
            {activeLightboxItem && (
              <>
                <Dialog.Title style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>
                  图片预览 · {activeLightboxItem.label}
                </Dialog.Title>
                <div className="nous-lightbox-stage">
                  <img
                    src={resolveComposerAttachmentUrl(activeLightboxItem) ?? activeLightboxItem.previewUrl}
                    alt={activeLightboxItem.label}
                    className="nous-lightbox-img"
                    data-testid="composer-lightbox-image"
                    style={{ transform: `scale(${lightboxZoom})` }}
                  />
                </div>
                <div className="nous-lightbox-bar" data-testid="composer-lightbox-controls">
                  {imageAttachments.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="nous-lightbox-btn"
                        data-testid="composer-lightbox-prev"
                        aria-label="上一张图片"
                        onClick={() => {
                          const prevIdx =
                            (activeLightboxIdx - 1 + imageAttachments.length) % imageAttachments.length;
                          setLightboxId(imageAttachments[prevIdx]!.id);
                          setLightboxZoom(1);
                        }}
                      >
                        <ChevronLeft size={14} />
                      </button>
                      <span className="mono" style={{ fontSize: 11, opacity: 0.85 }}>
                        {activeLightboxIdx + 1} / {imageAttachments.length}
                      </span>
                      <button
                        type="button"
                        className="nous-lightbox-btn"
                        data-testid="composer-lightbox-next"
                        aria-label="下一张图片"
                        onClick={() => {
                          const nextIdx = (activeLightboxIdx + 1) % imageAttachments.length;
                          setLightboxId(imageAttachments[nextIdx]!.id);
                          setLightboxZoom(1);
                        }}
                      >
                        <ChevronRight size={14} />
                      </button>
                    </>
                  )}
                  <span
                    data-testid="composer-lightbox-caption"
                    style={{
                      maxWidth: 260,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontWeight: 500,
                    }}
                    title={activeLightboxItem.label}
                  >
                    {activeLightboxItem.label}
                  </span>
                  {typeof activeLightboxItem.byteSize === "number" && activeLightboxItem.byteSize > 0 && (
                    <span className="mono" style={{ fontSize: 11, opacity: 0.72 }}>
                      {formatAttachmentBytes(activeLightboxItem.byteSize)}
                    </span>
                  )}
                  <button
                    type="button"
                    className="nous-lightbox-btn"
                    data-testid="composer-lightbox-zoom-out"
                    aria-label="缩小"
                    disabled={lightboxZoom <= 0.5}
                    onClick={() => setLightboxZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                  >
                    <ZoomOut size={13} />
                  </button>
                  <button
                    type="button"
                    className="nous-lightbox-btn mono"
                    data-testid="composer-lightbox-zoom-reset"
                    aria-label="重置缩放"
                    onClick={() => setLightboxZoom(1)}
                  >
                    {Math.round(lightboxZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="nous-lightbox-btn"
                    data-testid="composer-lightbox-zoom-in"
                    aria-label="放大"
                    disabled={lightboxZoom >= 3}
                    onClick={() => setLightboxZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                  >
                    <ZoomIn size={13} />
                  </button>
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      className="nous-lightbox-btn"
                      data-testid="composer-lightbox-close"
                      aria-label="关闭预览"
                    >
                      <X size={13} />
                    </button>
                  </Dialog.Close>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Pending Video Attachment Lightweight Preview Modal */}
      <Dialog.Root
        open={Boolean(activeVideoPreviewItem)}
        onOpenChange={(open) => {
          if (!open) setVideoPreviewId(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay
            className="nous-lightbox-overlay"
            data-testid="composer-video-preview-overlay"
          />
          <Dialog.Content
            className="nous-lightbox-content"
            data-testid="composer-video-preview-modal"
            aria-describedby={undefined}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                setVideoPreviewId(null);
              }
            }}
          >
            {activeVideoPreviewItem && (
              <>
                <Dialog.Title style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>
                  视频预览 · {activeVideoPreviewItem.attachment.label}
                </Dialog.Title>
                <div className="nous-lightbox-stage">
                  <video
                    controls
                    playsInline
                    src={activeVideoPreviewItem.src}
                    data-testid="composer-video-preview-player"
                    style={{
                      maxWidth: "min(88vw, 960px)",
                      maxHeight: "calc(var(--nous-vh, 100vh) - 160px)",
                      borderRadius: 10,
                      background: "#090b10",
                      boxShadow: "var(--shadow-float)",
                      display: "block",
                    }}
                  />
                </div>
                <div className="nous-lightbox-bar">
                  <Film size={13} />
                  <span
                    style={{
                      maxWidth: 320,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontWeight: 500,
                    }}
                    title={activeVideoPreviewItem.attachment.label}
                  >
                    {activeVideoPreviewItem.attachment.label}
                  </span>
                  {typeof activeVideoPreviewItem.attachment.byteSize === "number" &&
                    activeVideoPreviewItem.attachment.byteSize > 0 && (
                      <span className="mono" style={{ fontSize: 11, opacity: 0.72 }}>
                        {formatAttachmentBytes(activeVideoPreviewItem.attachment.byteSize)}
                      </span>
                    )}
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      className="nous-lightbox-btn"
                      data-testid="composer-video-preview-close"
                      aria-label="关闭视频预览"
                    >
                      <X size={13} />
                    </button>
                  </Dialog.Close>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

export interface RollbackOnlyConfirmDialogProps {
  plan: RollbackOnlyPlan | null;
  backfillChecked: boolean;
  onChangeBackfillChecked: (checked: boolean) => void;
  rollingBack: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

/**
 * Controlled Radix Dialog for Rollback-Only ("从此轮回滚" / "仅回退") with a default-checked
 * "同时将撤回消息回填至输入框" option so users can immediately inspect or refine recalled prompts.
 */
export function RollbackOnlyConfirmDialog({
  plan,
  backfillChecked,
  onChangeBackfillChecked,
  rollingBack,
  onClose,
  onConfirm,
}: RollbackOnlyConfirmDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Dialog.Root
      open={Boolean(plan)}
      onOpenChange={(open) => {
        if (!open && !rollingBack) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="rollback-only-dialog"
          style={{ width: "min(450px, calc(100vw - 24px))", padding: 20 }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            cancelBtnRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {plan && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  <div
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: "var(--radius-md)",
                      flexShrink: 0,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      background: "var(--status-danger-bg)",
                      color: "var(--status-danger)",
                    }}
                  >
                    <AlertTriangle size={17} />
                  </div>
                  <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.35 }}>
                    {plan.confirm.title}
                  </Dialog.Title>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    aria-label="关闭回滚确认框"
                  >
                    <X size={15} />
                  </button>
                </Dialog.Close>
              </div>

              <Dialog.Description
                style={{
                  margin: 0,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color: "var(--text-secondary)",
                  whiteSpace: "pre-line",
                }}
              >
                {plan.confirm.description}
              </Dialog.Description>

              {plan.confirm.detail && (
                <div
                  className="mono"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                    color: "var(--text-primary)",
                    wordBreak: "break-all",
                  }}
                >
                  {plan.confirm.detail}
                </div>
              )}

              {plan.recalledTurn && (
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    padding: "9px 11px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    cursor: "pointer",
                    fontSize: 12.5,
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 500 }}>
                    <input
                      type="checkbox"
                      data-testid="rollback-backfill-checkbox"
                      checked={backfillChecked}
                      onChange={(e) => onChangeBackfillChecked(e.target.checked)}
                    />
                    <span>同时将撤回消息回填至输入框</span>
                  </span>
                  <span
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-muted)",
                      paddingLeft: 22,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    第 {plan.recalledTurn.turnIndex} 轮：
                    {plan.recalledTurn.text.slice(0, 80) || "（含附件）"}
                    {plan.recalledTurn.artifacts.length > 0
                      ? ` · ${plan.recalledTurn.artifacts.length} 个附件`
                      : ""}
                  </span>
                </label>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  ref={cancelBtnRef}
                  type="button"
                  autoFocus
                  className="ui-btn ui-btn-sm"
                  disabled={rollingBack}
                  onClick={onClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="confirm-rollback-only-btn"
                  className="ui-btn ui-btn-sm ui-btn-danger-solid"
                  disabled={rollingBack}
                  onClick={() => void onConfirm()}
                >
                  {rollingBack ? "回滚中..." : plan.confirm.confirmLabel}
                </button>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
