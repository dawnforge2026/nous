import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  fetchSessionNativeCapabilities,
  hubFetch,
  setSessionNativeConfigOption,
  setSessionNativeMode,
  triggerSessionCompact,
  type ProviderCatalogEntry,
  type ProviderExtraConfigOption,
  type ProviderMode,
  type ProviderModeSemantic,
  type ProviderNativeCapabilitiesSnapshot,
  type SessionNativeGoalState,
  type SessionSummary,
} from "../../lib/api.js";

export const SESSION_NATIVE_META_EVENT = "nous:session-native-meta";
export const COMPACTION_UPDATE_EVENT = "nous:compaction-update";

export interface SessionNativeMetaEventDetail {
  nodeId?: string;
  sessionId?: string;
  provider?: string;
  snapshot: ProviderNativeCapabilitiesSnapshot;
}

export interface CompactionUpdateEventDetail {
  sessionId: string;
  status: string;
  tokensBefore?: number;
  tokensAfter?: number;
  summary?: string;
}

export function dispatchSessionNativeMetaEvent(detail: SessionNativeMetaEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SessionNativeMetaEventDetail>(SESSION_NATIVE_META_EVENT, { detail }),
  );
}

export function dispatchCompactionUpdateEvent(detail: CompactionUpdateEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<CompactionUpdateEventDetail>(COMPACTION_UPDATE_EVENT, { detail }),
  );
}

export function normalizeProviderKey(provider?: string | null): string {
  const trimmed = (provider ?? "").trim();
  return trimmed === "claude-code-acp" ? "claude-acp" : trimmed;
}

export function formatProviderShortBadge(provider?: string | null): string {
  const norm = (provider ?? "").trim().toLowerCase();
  if (!norm) return "ACP";
  if (norm.includes("antigravity") || norm === "agy" || norm.startsWith("agy-")) {
    return "AGY";
  }
  if (norm.includes("gemini")) {
    return "Gemini";
  }
  if (norm === "pi" || norm === "pi-acp" || norm === "nous-pi-acp" || norm.startsWith("pi-")) {
    return "Pi";
  }
  if (norm.includes("claude")) {
    return "Claude";
  }
  if (norm.includes("codex") || norm.includes("openai")) {
    return "Codex";
  }
  if (norm.includes("opencode")) {
    return "OpenCode";
  }
  return provider!.trim().slice(0, 12);
}

export function matchesNativeMetaEvent(
  detail: SessionNativeMetaEventDetail,
  session: Pick<SessionSummary, "id" | "nodeId" | "provider">,
): boolean {
  if (detail.sessionId && detail.sessionId === session.id) {
    return true;
  }
  if (
    !detail.sessionId &&
    detail.nodeId &&
    detail.nodeId === session.nodeId &&
    (detail.provider === session.provider || detail.snapshot.provider === session.provider)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true for CLI permission-tier modes (`default`, `accept_edits`, `auto`, `bypass`)
 * that are shadowed by Nous's own L0/L1/L2 permission control plane, so UI controls never
 * render redundant/conflicting permission choices alongside L0/L1/L2.
 */
export function isPermissionShadowedModeSemantic(semantic: ProviderModeSemantic): boolean {
  return (
    semantic === "default" ||
    semantic === "accept_edits" ||
    semantic === "auto" ||
    semantic === "bypass"
  );
}

/**
 * Extracts only non-permission, non-plan custom workflow modes (`semantic === "custom"`).
 */
export function getCustomWorkflowModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.filter((m) => !isPermissionShadowedModeSemantic(m.semantic) && m.semantic === "custom");
}

/**
 * Merges an incoming WS `session_native_meta` snapshot into local state, ensuring that
 * a `"live"` snapshot cleanly upgrades & replaces a prior `"fallback"` baseline catalog.
 */
export function mergeLiveNativeSnapshot(
  prev: ProviderNativeCapabilitiesSnapshot | null,
  incoming: ProviderNativeCapabilitiesSnapshot,
): ProviderNativeCapabilitiesSnapshot {
  const incomingSource = incoming.source ?? "live";
  if (!prev) {
    return { ...incoming, source: incomingSource };
  }
  const upgradingFromFallback = prev.source === "fallback" && incomingSource === "live";
  const mergedSupportsEffort =
    incoming.supportsEffort !== undefined
      ? incoming.supportsEffort
      : incoming.availableEfforts && incoming.availableEfforts.length > 0
        ? true
        : upgradingFromFallback
          ? incoming.supportsEffort
          : prev.supportsEffort;
  const mergedAvailableEfforts =
    mergedSupportsEffort === false
      ? undefined
      : incoming.availableEfforts && incoming.availableEfforts.length > 0
        ? incoming.availableEfforts
        : upgradingFromFallback
          ? incoming.availableEfforts
          : prev.availableEfforts;
  const mergedAvailableModels = (() => {
    const incomingModels = incoming.availableModels;
    const prevModels = prev.availableModels;
    if (!incomingModels || incomingModels.length === 0) {
      return upgradingFromFallback ? incomingModels : prevModels;
    }
    if (!prevModels || prevModels.length === 0 || upgradingFromFallback) {
      return incomingModels;
    }
    const prevById = new Map(prevModels.map((m) => [m.id, m]));
    return incomingModels.map((m) => {
      const old = prevById.get(m.id);
      if (!old) return m;
      return {
        ...old,
        ...m,
        ...(m.supportedEfforts !== undefined
          ? { supportedEfforts: m.supportedEfforts }
          : old.supportedEfforts !== undefined
            ? { supportedEfforts: old.supportedEfforts }
            : {}),
        ...(m.supportsEffort !== undefined
          ? { supportsEffort: m.supportsEffort }
          : old.supportsEffort !== undefined
            ? { supportsEffort: old.supportsEffort }
            : {}),
      };
    });
  })();
  return {
    ...prev,
    ...incoming,
    source: incomingSource,
    availableCommands:
      upgradingFromFallback || incoming.availableCommands.length > 0
        ? incoming.availableCommands
        : prev.availableCommands,
    availableModes:
      upgradingFromFallback || incoming.availableModes.length > 0
        ? incoming.availableModes
        : prev.availableModes,
    extraConfigOptions:
      upgradingFromFallback || incoming.extraConfigOptions.length > 0
        ? incoming.extraConfigOptions
        : prev.extraConfigOptions,
    availableModels: mergedAvailableModels,
    availableEfforts: mergedAvailableEfforts,
    ...(mergedSupportsEffort !== undefined ? { supportsEffort: mergedSupportsEffort } : {}),
  };
}

export function resolveCurrentProviderMode(
  modes: readonly ProviderMode[],
  currentModeId?: string | null,
): ProviderMode | null {
  if (modes.length === 0) return null;
  if (currentModeId) {
    const exact = modes.find(
      (m) => m.id === currentModeId || m.id.toLowerCase() === currentModeId.toLowerCase(),
    );
    if (exact) return exact;
  }
  return modes.find((m) => m.semantic === "default") ?? modes[0] ?? null;
}

/**
 * Resolves the target modeId when toggling Plan mode via `/plan`, `Shift+Tab`, or `[退出 Plan]`.
 * Returns `null` when the provider does not advertise a Plan mode.
 */
export function resolveTogglePlanModeId(
  modes: readonly ProviderMode[],
  currentModeId?: string | null,
  preferredTargetModeId?: string | null,
): string | null {
  if (modes.length === 0) return null;
  const planMode =
    (preferredTargetModeId
      ? modes.find(
          (m) =>
            m.id.toLowerCase() === preferredTargetModeId.toLowerCase() ||
            m.semantic === "plan",
        )
      : undefined) ?? modes.find((m) => m.semantic === "plan" || m.id.toLowerCase() === "plan");
  if (!planMode) return null;

  const defaultMode =
    modes.find((m) => m.semantic === "default") ??
    modes.find((m) => m.id !== planMode.id && !m.requiresWritePermission) ??
    modes.find((m) => m.id !== planMode.id);
  const current = resolveCurrentProviderMode(modes, currentModeId);
  const isCurrentlyPlan =
    current?.semantic === "plan" || current?.id.toLowerCase() === planMode.id.toLowerCase();

  if (isCurrentlyPlan) {
    return defaultMode?.id ?? "default";
  }
  return planMode.id;
}

const INACTIVE_EXTRA_CONFIG_VALUES = new Set([
  "",
  "off",
  "false",
  "0",
  "default",
  "normal",
  "standard",
  "disabled",
  "none",
]);

export function isExtraConfigOptionActive(opt: ProviderExtraConfigOption): boolean {
  const val = (opt.currentValue ?? "").trim().toLowerCase();
  if (INACTIVE_EXTRA_CONFIG_VALUES.has(val)) return false;
  return true;
}

export function hasActiveExtraConfigOption(options: readonly ProviderExtraConfigOption[]): boolean {
  return options.some((opt) => isExtraConfigOptionActive(opt));
}

export function isActiveGoalState(goal?: SessionNativeGoalState | null): boolean {
  if (!goal) return false;
  const status = goal.status.trim().toLowerCase();
  if (!status) return false;
  return (
    status !== "completed" &&
    status !== "done" &&
    status !== "cancelled" &&
    status !== "canceled" &&
    status !== "idle" &&
    status !== "stopped"
  );
}

export const CANONICAL_EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const CANONICAL_EFFORT_SET: ReadonlySet<string> = new Set<string>(CANONICAL_EFFORT_LEVELS);
export const STANDARD_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;
export const PI_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
export const ALL_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export function normalizeCanonicalEffort(raw?: string | null): string | null {
  const lower = (raw ?? "").trim().toLowerCase();
  if (!lower) return null;
  if (lower === "none") return "off";
  return CANONICAL_EFFORT_SET.has(lower) ? lower : null;
}

export function sanitizeAdvertisedEfforts(raw?: readonly string[] | null): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const val = normalizeCanonicalEffort(String(item ?? ""));
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

export function resolveEffortChoices(
  provider?: string | null,
  currentEffort?: string | null,
  advertisedEfforts?: readonly string[] | null,
): readonly string[] {
  const norm = (provider ?? "").trim().toLowerCase();
  const cur = normalizeCanonicalEffort(currentEffort);

  if (Array.isArray(advertisedEfforts) && advertisedEfforts.length > 0) {
    const out = sanitizeAdvertisedEfforts(advertisedEfforts);
    if (out.length > 0) {
      if (cur && !out.includes(cur)) {
        out.push(cur);
      }
      return out;
    }
  }

  const base: readonly string[] =
    norm === "pi" || norm === "pi-acp" || norm === "nous-pi-acp" || norm.startsWith("pi-")
      ? PI_EFFORT_LEVELS
      : STANDARD_EFFORT_LEVELS;

  if (cur && !base.includes(cur)) {
    return [...base, cur];
  }
  return base;
}

export interface ResolvedModelEffortState {
  choices: readonly string[];
  supportsEffort: boolean;
  unsupportedReason?: "model" | "provider";
}

/**
 * Resolves the real reasoning/effort state for a `(provider, model)` pair using strict priority:
 * 1. Target model's discovered `supportedEfforts` / `supportsEffort`
 * 2. Live session `nativeCapabilities.availableEfforts` / `supportsEffort` (when on active session)
 * 3. Provider catalog's live `availableEfforts` / `supportsEffort`
 * 4. Honest static fallback (only when `supportsEffort !== false` and no live data exists yet)
 */
export function resolveModelEffortState(params: {
  provider?: string | null;
  currentEffort?: string | null;
  modelSupportedEfforts?: readonly string[] | null;
  modelSupportsEffort?: boolean;
  sessionAvailableEfforts?: readonly string[] | null;
  sessionSupportsEffort?: boolean;
  providerAvailableEfforts?: readonly string[] | null;
  providerSupportsEffort?: boolean;
  includeCurrentEffort?: boolean;
}): ResolvedModelEffortState {
  const cur = params.includeCurrentEffort ? normalizeCanonicalEffort(params.currentEffort) : null;
  const appendCur = (list: string[]): string[] => {
    if (cur && !list.includes(cur)) return [...list, cur];
    return list;
  };

  // 1. Model-level explicit unsupported or empty supportedEfforts
  if (
    params.modelSupportsEffort === false ||
    (Array.isArray(params.modelSupportedEfforts) && params.modelSupportedEfforts.length === 0)
  ) {
    return { choices: [], supportsEffort: false, unsupportedReason: "model" };
  }
  const modelEfforts = sanitizeAdvertisedEfforts(params.modelSupportedEfforts);
  if (modelEfforts.length > 0) {
    // Real live per-model efforts are authoritative — NEVER resurrect an unsupported currentEffort
    return { choices: modelEfforts, supportsEffort: true };
  }

  // 2. Active session-level live capabilities
  if (params.sessionSupportsEffort === false) {
    return { choices: [], supportsEffort: false, unsupportedReason: "provider" };
  }
  const sessionEfforts = sanitizeAdvertisedEfforts(params.sessionAvailableEfforts);
  if (sessionEfforts.length > 0) {
    // Real live session efforts are authoritative — NEVER resurrect an unsupported currentEffort
    return { choices: sessionEfforts, supportsEffort: true };
  }

  // 3. Provider-catalog live capabilities
  if (params.providerSupportsEffort === false) {
    return { choices: [], supportsEffort: false, unsupportedReason: "provider" };
  }
  const providerEfforts = sanitizeAdvertisedEfforts(params.providerAvailableEfforts);
  if (providerEfforts.length > 0) {
    // Real live provider catalog efforts are authoritative — NEVER resurrect an unsupported currentEffort
    return { choices: providerEfforts, supportsEffort: true };
  }

  // 4. Honest static fallback (only when no live capability says unsupported)
  return {
    choices: resolveEffortChoices(params.provider, cur),
    supportsEffort: true,
  };
}

export interface ResolveComposerEffortContextParams {
  currentProvider: string;
  currentModel: string;
  currentEffort?: string | null;
  currentModelMeta?: {
    supportedEfforts?: readonly string[] | null;
    supportsEffort?: boolean;
  } | null;
  currentProviderMeta?: {
    availableEfforts?: readonly string[] | null;
    supportsEffort?: boolean;
  } | null;
  nativeCapabilities?: Pick<
    ProviderNativeCapabilitiesSnapshot,
    "provider" | "availableEfforts" | "supportsEffort" | "availableModels"
  > | null;
  activeTabProviderId: string;
  activeTabProviderMeta?: {
    availableEfforts?: readonly string[] | null;
    supportsEffort?: boolean;
    models?: ReadonlyArray<{
      supportedEfforts?: readonly string[] | null;
      supportsEffort?: boolean;
    }>;
  } | null;
  pendingEffortForActiveTab?: string | null;
}

export interface ResolvedComposerEffortContext {
  isCrossProviderTab: boolean;
  currentEffortState: ResolvedModelEffortState;
  displayedCurrentEffort: string;
  activeTabEffortState: ResolvedModelEffortState;
  activeTabEffortValue: string;
}

/**
 * Shared effort-state resolver for both Main Composer and SideChat Composer.
 * Keeps trigger-pill effort display and popover effort controls 100% consistent by
 * combining per-model metadata, live session `nativeCapabilities` (when provider matches),
 * and provider catalog capabilities through one canonical pipeline.
 */
export function resolveComposerEffortContext(
  params: ResolveComposerEffortContextParams,
): ResolvedComposerEffortContext {
  const normCurrentProv = normalizeProviderKey(params.currentProvider);
  const normTabProv = normalizeProviderKey(params.activeTabProviderId);
  const isCrossProviderTab = normTabProv !== normCurrentProv;

  const capMatchesProvider = Boolean(
    params.nativeCapabilities &&
      normalizeProviderKey(params.nativeCapabilities.provider) === normCurrentProv,
  );
  const liveModelMeta = capMatchesProvider
    ? params.nativeCapabilities?.availableModels?.find((m) => m.id === params.currentModel)
    : undefined;

  const modelSupportedEfforts =
    liveModelMeta?.supportedEfforts !== undefined
      ? liveModelMeta.supportedEfforts
      : params.currentModelMeta?.supportedEfforts;
  const modelSupportsEffort =
    liveModelMeta?.supportsEffort !== undefined
      ? liveModelMeta.supportsEffort
      : params.currentModelMeta?.supportsEffort;

  const currentEffortState = resolveModelEffortState({
    provider: params.currentProvider,
    currentEffort: params.currentEffort,
    modelSupportedEfforts,
    modelSupportsEffort,
    sessionAvailableEfforts: capMatchesProvider
      ? params.nativeCapabilities?.availableEfforts
      : undefined,
    sessionSupportsEffort: capMatchesProvider
      ? params.nativeCapabilities?.supportsEffort
      : undefined,
    providerAvailableEfforts: params.currentProviderMeta?.availableEfforts,
    providerSupportsEffort: params.currentProviderMeta?.supportsEffort,
    includeCurrentEffort: false,
  });

  const displayedCurrentEffort =
    !currentEffortState.supportsEffort || currentEffortState.choices.length === 0
      ? (params.currentEffort ?? "")
      : reconcileEffortForProvider(
          params.currentEffort,
          params.currentProvider,
          currentEffortState.choices,
        );

  let activeTabEffortState: ResolvedModelEffortState;
  if (!isCrossProviderTab) {
    activeTabEffortState = currentEffortState;
  } else {
    const tabModels = params.activeTabProviderMeta?.models;
    const allModelsExplicitlyUnsupported =
      Boolean(tabModels?.length) &&
      tabModels!.every(
        (m) =>
          m.supportsEffort === false ||
          (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length === 0),
      );
    activeTabEffortState = resolveModelEffortState({
      provider: params.activeTabProviderId,
      currentEffort: params.pendingEffortForActiveTab ?? null,
      providerAvailableEfforts: params.activeTabProviderMeta?.availableEfforts,
      providerSupportsEffort:
        params.activeTabProviderMeta?.supportsEffort !== undefined
          ? params.activeTabProviderMeta.supportsEffort
          : allModelsExplicitlyUnsupported
            ? false
            : undefined,
      includeCurrentEffort: false,
    });
  }

  const activeTabEffortValue = !isCrossProviderTab
    ? displayedCurrentEffort
    : (params.pendingEffortForActiveTab ??
      reconcileEffortForProvider(
        displayedCurrentEffort,
        params.activeTabProviderId,
        activeTabEffortState.supportsEffort ? activeTabEffortState.choices : [],
      ));

  return {
    isCrossProviderTab,
    currentEffortState,
    displayedCurrentEffort,
    activeTabEffortState,
    activeTabEffortValue,
  };
}

export interface UseSessionNativeCapabilitiesSnapshotParams {
  hubUrl: string;
  sessionId?: string | null;
  nodeId?: string | null;
  provider?: string | null;
  model?: string | null;
  active?: boolean;
  reconnectTick?: number;
}

/**
 * Lightweight live `ProviderNativeCapabilitiesSnapshot` hook shared by SideChat and secondary
 * composers. Fetches `/api/v1/sessions/:id/native-capabilities` (gated on `active`) and subscribes
 * to live `SESSION_NATIVE_META_EVENT` updates so SideChat effort/capability display stays in lockstep
 * with Main Composer and the actual runtime harness.
 */
export function useSessionNativeCapabilitiesSnapshot({
  hubUrl,
  sessionId,
  nodeId,
  provider,
  model,
  active = true,
  reconnectTick = 0,
}: UseSessionNativeCapabilitiesSnapshotParams): ProviderNativeCapabilitiesSnapshot | null {
  const [snapshot, setSnapshot] = useState<ProviderNativeCapabilitiesSnapshot | null>(null);
  const targetRef = useRef({
    sessionId: sessionId ?? "",
    nodeId: nodeId ?? "",
    provider: provider ?? "",
  });
  targetRef.current = {
    sessionId: sessionId ?? "",
    nodeId: nodeId ?? "",
    provider: provider ?? "",
  };

  useEffect(() => {
    if (!active || !hubUrl || !sessionId) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    void fetchSessionNativeCapabilities(hubUrl, sessionId, ctrl.signal)
      .then((res) => {
        if (!cancelled) setSnapshot(res);
      })
      .catch(() => {
        // Gracefully ignore when Hub is older or offline
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [active, hubUrl, sessionId, nodeId, provider, model, reconnectTick]);

  useEffect(() => {
    if (typeof window === "undefined" || !active || !sessionId) return;
    const onNativeMeta = (evt: Event) => {
      const detail = (evt as CustomEvent<SessionNativeMetaEventDetail>).detail;
      if (!detail?.snapshot) return;
      const cur = targetRef.current;
      if (!cur.sessionId) return;
      if (
        !matchesNativeMetaEvent(detail, {
          id: cur.sessionId,
          nodeId: cur.nodeId,
          provider: cur.provider,
        })
      ) {
        return;
      }
      setSnapshot((prev) => mergeLiveNativeSnapshot(prev, detail.snapshot));
    };
    window.addEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
    return () => window.removeEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
  }, [active, sessionId]);

  return snapshot;
}

export interface UseProviderModelCatalogOptions {
  /** When false, pauses background fetches until active becomes true (default: true). */
  active?: boolean;
  /** WebSocket reconnect counter; increments trigger a fresh catalog fetch post-restart. */
  reconnectTick?: number;
  /** Debounce window (ms) for coalescing bursts of `SESSION_NATIVE_META_EVENT` notifications (default: 180ms). */
  nativeMetaDebounceMs?: number;
}

/**
 * Live-refreshed `/api/v1/providers/models` catalog hook shared by Main Composer and SideChat.
 * Automatically refreshes on mount/hub switch, WS `reconnectTick`, debounced `SESSION_NATIVE_META_EVENT`,
 * and imperative `refreshProviderCatalog()` (e.g. when the model picker popover opens), while cancelling
 * superseded/unmounted fetches cleanly via `AbortController`.
 */
export function useProviderModelCatalog(
  hubUrl: string,
  opts: UseProviderModelCatalogOptions = {},
): {
  providerCatalog: ProviderCatalogEntry[];
  refreshProviderCatalog: () => void;
} {
  const { active = true, reconnectTick = 0, nativeMetaDebounceMs = 180 } = opts;
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const abortCtrlRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;

  const refreshProviderCatalog = useCallback(() => {
    const url = hubUrlRef.current;
    if (!url) return;
    if (abortCtrlRef.current) {
      abortCtrlRef.current.abort();
    }
    const ctrl = new AbortController();
    abortCtrlRef.current = ctrl;
    void hubFetch<{ providers?: ProviderCatalogEntry[] }>(url, "/api/v1/providers/models", {
      signal: ctrl.signal,
    })
      .then((res) => {
        if (ctrl.signal.aborted) return;
        if (Array.isArray(res.providers)) {
          setProviderCatalog(res.providers);
        }
      })
      .catch(() => {
        // Ignore aborted or transient offline errors; next trigger retries cleanly
      });
  }, []);

  // Fetch on initial mount, hubUrl change, becoming active, or WS reconnectTick
  useEffect(() => {
    if (!active || !hubUrl) return;
    refreshProviderCatalog();
  }, [active, hubUrl, reconnectTick, refreshProviderCatalog]);

  // Coalesce bursts of `SESSION_NATIVE_META_EVENT` into a single catalog refresh
  useEffect(() => {
    if (typeof window === "undefined" || !active || !hubUrl) return;
    const onNativeMeta = () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        refreshProviderCatalog();
      }, Math.max(0, nativeMetaDebounceMs));
    };
    window.addEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
    return () => {
      window.removeEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [active, hubUrl, nativeMetaDebounceMs, refreshProviderCatalog]);

  // Cancel any in-flight request on unmount
  useEffect(() => {
    return () => {
      if (abortCtrlRef.current) {
        abortCtrlRef.current.abort();
        abortCtrlRef.current = null;
      }
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  return { providerCatalog, refreshProviderCatalog };
}

/**
 * Reconciles an existing effort value against a target model/provider's allowed effort choices
 * when switching models or providers (e.g. clamping `"max"` -> `"xhigh"`/`"high"`, `"xhigh"` -> `"high"`,
 * or `"off"`/`"minimal"` -> `"low"`).
 */
export function reconcileEffortForProvider(
  currentEffort: string | null | undefined,
  targetProvider: string,
  targetAdvertisedEfforts?: readonly string[] | null,
): string {
  const cur = normalizeCanonicalEffort(currentEffort);
  // Explicit empty list means target model does not use effort; keep a valid schema effort value
  if (Array.isArray(targetAdvertisedEfforts) && targetAdvertisedEfforts.length === 0) {
    return cur ?? "medium";
  }
  const choices = resolveEffortChoices(targetProvider, null, targetAdvertisedEfforts);
  if (cur && choices.includes(cur)) {
    return cur;
  }
  if (cur === "max") {
    if (choices.includes("xhigh")) return "xhigh";
    if (choices.includes("high")) return "high";
  }
  if (cur === "xhigh") {
    if (choices.includes("high")) return "high";
    if (choices.includes("max")) return "max";
  }
  if (cur === "off" || cur === "minimal") {
    if (choices.includes("low")) return "low";
  }
  return choices.includes("medium") ? "medium" : (choices[0] ?? "medium");
}

export function shouldClearCompactingOnLifecycleChange(params: {
  compacting: boolean;
  prevRunning: boolean;
  isRunning: boolean;
  reconnectTickChanged: boolean;
}): boolean {
  if (!params.compacting) return false;
  // Unconditionally clear compacting when an active turn terminates (normal end, error, or cancel)
  // even if the provider did not emit a terminal compaction_update(completed) frame.
  if (params.prevRunning && !params.isRunning) return true;
  // Clear stale compacting banner after WebSocket reconnect when the session is no longer running.
  if (params.reconnectTickChanged && !params.isRunning) return true;
  return false;
}

export interface UseSessionNativeCapabilitiesParams {
  hubUrl: string;
  session: SessionSummary;
  activeStreamSessionId: string;
  effectiveCwd?: string;
  isRunning: boolean;
  reconnectTick?: number;
  onRefresh: () => void;
}

export function useSessionNativeCapabilities({
  hubUrl,
  session,
  activeStreamSessionId,
  effectiveCwd,
  isRunning,
  reconnectTick,
  onRefresh,
}: UseSessionNativeCapabilitiesParams) {
  const [snapshot, setSnapshot] = useState<ProviderNativeCapabilitiesSnapshot | null>(null);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [switchingConfigId, setSwitchingConfigId] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [compactionStatus, setCompactionStatus] = useState<string | null>(null);

  const activeSessionRef = useRef(activeStreamSessionId);
  activeSessionRef.current = activeStreamSessionId;
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // Initial + session/provider/model switch fetch
  useEffect(() => {
    if (!hubUrl || !activeStreamSessionId) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    setCompacting(false);
    setCompactionStatus(null);
    void fetchSessionNativeCapabilities(hubUrl, activeStreamSessionId, ctrl.signal)
      .then((res) => {
        if (!cancelled) setSnapshot(res);
      })
      .catch(() => {
        // Gracefully ignore when Hub is older or offline
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [hubUrl, activeStreamSessionId, session.provider, session.model, session.nodeId]);

  // Live /ws/ui `session_native_meta` & `compaction_update` subscriptions
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onNativeMeta = (evt: Event) => {
      const detail = (evt as CustomEvent<SessionNativeMetaEventDetail>).detail;
      if (!detail?.snapshot) return;
      const curSession = {
        id: activeSessionRef.current,
        nodeId: sessionRef.current.nodeId,
        provider: sessionRef.current.provider,
      };
      if (!matchesNativeMetaEvent(detail, curSession)) return;
      setSnapshot((prev) => mergeLiveNativeSnapshot(prev, detail.snapshot));
    };

    const onCompactionUpdate = (evt: Event) => {
      const detail = (evt as CustomEvent<CompactionUpdateEventDetail>).detail;
      if (!detail || detail.sessionId !== activeSessionRef.current) return;
      const st = (detail.status ?? "").trim().toLowerCase();
      if (st === "in_progress" || st === "started" || st === "running") {
        setCompactionStatus(st);
        setCompacting(true);
      } else if (
        st === "completed" ||
        st === "done" ||
        st === "failed" ||
        st === "error" ||
        st === "cancelled" ||
        st === "turn_terminated"
      ) {
        setCompacting(false);
        setCompactionStatus(st === "turn_terminated" ? null : st);
        if (st === "completed" || st === "done") {
          const after =
            typeof detail.tokensAfter === "number"
              ? `（压缩后 ${Math.round(detail.tokensAfter / 1000)}K tokens）`
              : "";
          toast.success(`上下文原地压缩完成${after}`);
          onRefresh();
        }
      } else {
        setCompactionStatus(st || null);
      }
    };

    window.addEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
    window.addEventListener(COMPACTION_UPDATE_EVENT, onCompactionUpdate);
    return () => {
      window.removeEventListener(SESSION_NATIVE_META_EVENT, onNativeMeta);
      window.removeEventListener(COMPACTION_UPDATE_EVENT, onCompactionUpdate);
    };
  }, [onRefresh]);

  // Reset compacting state when turn finishes without explicit compaction_update(completed)
  // or after WS reconnect when the session is no longer running.
  const prevRunningRef = useRef(isRunning);
  const prevReconnectTickRef = useRef<number | undefined>(reconnectTick);
  useEffect(() => {
    const reconnectTickChanged =
      reconnectTick !== undefined && prevReconnectTickRef.current !== reconnectTick;
    if (
      shouldClearCompactingOnLifecycleChange({
        compacting,
        prevRunning: prevRunningRef.current,
        isRunning,
        reconnectTickChanged,
      })
    ) {
      setCompacting(false);
      setCompactionStatus(null);
    }
    prevRunningRef.current = isRunning;
    prevReconnectTickRef.current = reconnectTick;
  }, [isRunning, compacting, reconnectTick]);

  // Merge persisted session.currentModeId / session.extraConfigOptions overrides into snapshot view
  const effectiveCapabilities = useMemo<ProviderNativeCapabilitiesSnapshot | null>(() => {
    if (!snapshot) return null;
    const persistedMode = session.currentModeId ?? snapshot.currentModeId ?? null;
    const persistedExtra = session.extraConfigOptions;
    const extraConfigOptions =
      persistedExtra && Object.keys(persistedExtra).length > 0
        ? snapshot.extraConfigOptions.map((opt) =>
            Object.prototype.hasOwnProperty.call(persistedExtra, opt.id)
              ? { ...opt, currentValue: persistedExtra[opt.id]! }
              : opt,
          )
        : snapshot.extraConfigOptions;
    return {
      ...snapshot,
      currentModeId: persistedMode,
      extraConfigOptions,
    };
  }, [snapshot, session.currentModeId, session.extraConfigOptions]);

  const availableModes = effectiveCapabilities?.availableModes ?? [];
  const currentMode = useMemo(
    () => resolveCurrentProviderMode(availableModes, effectiveCapabilities?.currentModeId),
    [availableModes, effectiveCapabilities?.currentModeId],
  );
  const isPlanMode = currentMode?.semantic === "plan";
  const hasPlanMode = useMemo(
    () => availableModes.some((m) => m.semantic === "plan" || m.id.toLowerCase() === "plan"),
    [availableModes],
  );
  const activeExtraConfigBadge = useMemo(
    () => hasActiveExtraConfigOption(effectiveCapabilities?.extraConfigOptions ?? []),
    [effectiveCapabilities?.extraConfigOptions],
  );
  const goalState = effectiveCapabilities?.goalState ?? null;
  const supportsCompact = Boolean(effectiveCapabilities?.supportsCompact);
  const supportsSteer = resolveProviderSupportsSteer(session.provider, effectiveCapabilities);

  const handleSetMode = useCallback(
    async (modeId: string) => {
      const targetId = modeId.trim();
      if (!targetId || switchingMode) return;
      setSwitchingMode(true);
      try {
        const res = await setSessionNativeMode(hubUrl, activeSessionRef.current, targetId);
        if (res.snapshot) {
          setSnapshot(res.snapshot);
        }
        const matched = res.snapshot?.availableModes.find((m) => m.id === targetId);
        toast.success(`已切换模式为 ${matched?.name ?? targetId}`);
        onRefresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换模式失败");
      } finally {
        setSwitchingMode(false);
      }
    },
    [hubUrl, onRefresh, switchingMode],
  );

  const handleTogglePlanMode = useCallback(
    async (preferredTargetModeId?: string | null) => {
      const nextId = resolveTogglePlanModeId(
        availableModes,
        effectiveCapabilities?.currentModeId,
        preferredTargetModeId,
      );
      if (!nextId) return;
      await handleSetMode(nextId);
    },
    [availableModes, effectiveCapabilities?.currentModeId, handleSetMode],
  );

  const handleSetConfigOption = useCallback(
    async (configId: string, value: string) => {
      if (!configId || switchingConfigId) return;
      setSwitchingConfigId(configId);
      try {
        const res = await setSessionNativeConfigOption(
          hubUrl,
          activeSessionRef.current,
          configId,
          value,
        );
        if (res.snapshot) {
          setSnapshot(res.snapshot);
        }
        const opt = res.snapshot?.extraConfigOptions.find((o) => o.id === configId);
        const choice = opt?.options.find((c) => c.value === value);
        toast.success(`已更新 ${opt?.name ?? configId}：${choice?.name ?? value}`);
        onRefresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新配置项失败");
      } finally {
        setSwitchingConfigId(null);
      }
    },
    [hubUrl, onRefresh, switchingConfigId],
  );

  const handleTriggerCompact = useCallback(async () => {
    if (compacting || isRunning) return;
    setCompacting(true);
    setCompactionStatus("requested");
    try {
      await triggerSessionCompact(hubUrl, activeSessionRef.current, {
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      });
      toast.info("已触发底层原地压缩 (/compact)");
      onRefresh();
    } catch (err) {
      setCompacting(false);
      setCompactionStatus(null);
      toast.error(err instanceof Error ? err.message : "触发原地压缩失败");
    }
  }, [compacting, isRunning, hubUrl, effectiveCwd, onRefresh]);

  return {
    capabilities: effectiveCapabilities,
    availableModes,
    currentMode,
    isPlanMode,
    hasPlanMode,
    extraConfigOptions: effectiveCapabilities?.extraConfigOptions ?? [],
    activeExtraConfigBadge,
    supportsCompact,
    supportsSteer,
    compacting,
    compactionStatus,
    goalState: isActiveGoalState(goalState) ? goalState : null,
    switchingMode,
    switchingConfigId,
    handleSetMode,
    handleTogglePlanMode,
    handleSetConfigOption,
    handleTriggerCompact,
  };
}

/**
 * Resolves whether the active session's ACP harness supports native soft mid-turn steering
 * (`_meta.steering.supported` or `sessionCapabilities.steer`).
 * Uses the live/fallback `ProviderNativeCapabilitiesSnapshot.supportsSteer` flag when present,
 * falling back to known native-steer harnesses (`pi-acp`) vs non-native harnesses (`agy-acp`,
 * `claude-acp`, `codex-acp`).
 */
export function resolveProviderSupportsSteer(
  provider?: string | null,
  snapshot?: Pick<ProviderNativeCapabilitiesSnapshot, "supportsSteer"> | null,
): boolean {
  if (typeof snapshot?.supportsSteer === "boolean") {
    return snapshot.supportsSteer;
  }
  const norm = (provider ?? "").trim().toLowerCase();
  return norm === "pi-acp" || norm === "pi" || norm === "nous-pi-acp";
}
