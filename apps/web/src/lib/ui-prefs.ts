import type { InspectorDiffMode, InspectorTab } from "../components/inspector/helpers.js";
import type { WorkstreamSubTab } from "../views/workstream/helpers.js";

export const SIDEBAR_ACTIVE_TAB_STORAGE_KEY = "nous.sidebar.activeTab";
export const SIDEBAR_HIDDEN_STORAGE_KEY = "nous.sidebar.hidden";
export const SIDEBAR_WORKSTREAMS_EXPANDED_STORAGE_KEY = "nous.sidebar.workstreamsExpanded";
export const SIDEBAR_EXPANDED_WORKSTREAMS_STORAGE_KEY = "nous.sidebar.expandedWorkstreams";
export const SIDEBAR_EXPANDED_BOTS_STORAGE_KEY = "nous.sidebar.expandedBots";
export const SIDEBAR_EXPANDED_PROJECTS_STORAGE_KEY = "nous.sidebar.expandedProjects";
export const INSPECTOR_OPEN_STORAGE_KEY = "nous.inspector.open";
export const INSPECTOR_TAB_STORAGE_KEY = "nous.inspector.tab";
export const INSPECTOR_DIFF_BASE_REF_STORAGE_KEY = "nous.inspector.diffBaseRefByScope";
export const WORKSTREAM_LAST_SUBTAB_STORAGE_KEY = "nous.workstream.lastSubTab";
export const WORKSTREAM_LIST_VIEW_MODE_STORAGE_KEY = "nous.workstream.listViewMode";

export type WorkstreamListViewMode = "kanban" | "list";

const MAX_PERSISTED_MAP_KEYS = 200;
const MAX_INSPECTOR_PANE_STATES = 20;

const VALID_INSPECTOR_TABS = new Set<InspectorTab>([
  "sidechat",
  "deliverables",
  "diff",
  "child",
  "schedule",
  "files",
  "web",
  "info",
]);

const VALID_WORKSTREAM_SUBTABS = new Set<WorkstreamSubTab>([
  "brief",
  "sessions",
  "recipes",
  "trace",
  "worktrees",
  "archive",
]);

function readBoolPref(
  key: string,
  defaultValue: boolean,
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return defaultValue;
    const raw = target.getItem(key);
    if (raw === "1" || raw === "true") return true;
    if (raw === "0" || raw === "false") return false;
  } catch {
    // Ignore restricted storage environments
  }
  return defaultValue;
}

function saveBoolPref(
  key: string,
  value: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return;
    target.setItem(key, value ? "1" : "0");
  } catch {
    // Ignore restricted storage environments
  }
}

export function readBoolMapPref(
  key: string,
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, boolean> {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return {};
    const raw = target.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "boolean" && k.trim().length > 0) {
        out[k] = v;
        count += 1;
        if (count >= MAX_PERSISTED_MAP_KEYS) break;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBoolMapPref(
  key: string,
  map: Readonly<Record<string, boolean>>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return;
    const entries = Object.entries(map).filter(
      ([k, v]) => k.trim().length > 0 && typeof v === "boolean",
    );
    const bounded =
      entries.length > MAX_PERSISTED_MAP_KEYS
        ? entries.slice(entries.length - MAX_PERSISTED_MAP_KEYS)
        : entries;
    target.setItem(key, JSON.stringify(Object.fromEntries(bounded)));
  } catch {
    // Ignore restricted storage environments
  }
}

export function readSavedSidebarHidden(storage?: Pick<Storage, "getItem"> | null): boolean {
  return readBoolPref(SIDEBAR_HIDDEN_STORAGE_KEY, false, storage);
}

export function saveSidebarHidden(hidden: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  saveBoolPref(SIDEBAR_HIDDEN_STORAGE_KEY, hidden, storage);
}

export function readSavedWorkstreamsExpanded(storage?: Pick<Storage, "getItem"> | null): boolean {
  return readBoolPref(SIDEBAR_WORKSTREAMS_EXPANDED_STORAGE_KEY, true, storage);
}

export function saveWorkstreamsExpanded(
  expanded: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveBoolPref(SIDEBAR_WORKSTREAMS_EXPANDED_STORAGE_KEY, expanded, storage);
}

export function readSavedExpandedWorkstreamIds(
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, boolean> {
  return readBoolMapPref(SIDEBAR_EXPANDED_WORKSTREAMS_STORAGE_KEY, storage);
}

export function saveExpandedWorkstreamIds(
  map: Readonly<Record<string, boolean>>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveBoolMapPref(SIDEBAR_EXPANDED_WORKSTREAMS_STORAGE_KEY, map, storage);
}

export function readSavedExpandedBotIds(
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, boolean> {
  return readBoolMapPref(SIDEBAR_EXPANDED_BOTS_STORAGE_KEY, storage);
}

export function saveExpandedBotIds(
  map: Readonly<Record<string, boolean>>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveBoolMapPref(SIDEBAR_EXPANDED_BOTS_STORAGE_KEY, map, storage);
}

export function readSavedExpandedProjectIds(
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, boolean> {
  return readBoolMapPref(SIDEBAR_EXPANDED_PROJECTS_STORAGE_KEY, storage);
}

export function saveExpandedProjectIds(
  map: Readonly<Record<string, boolean>>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  saveBoolMapPref(SIDEBAR_EXPANDED_PROJECTS_STORAGE_KEY, map, storage);
}

export function readSavedInspectorOpen(storage?: Pick<Storage, "getItem"> | null): boolean {
  return readBoolPref(INSPECTOR_OPEN_STORAGE_KEY, false, storage);
}

export function saveInspectorOpen(open: boolean, storage?: Pick<Storage, "setItem"> | null): void {
  saveBoolPref(INSPECTOR_OPEN_STORAGE_KEY, open, storage);
}

export function hasSavedInspectorTab(storage?: Pick<Storage, "getItem"> | null): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = target?.getItem(INSPECTOR_TAB_STORAGE_KEY) as InspectorTab | null;
    return Boolean(raw && VALID_INSPECTOR_TABS.has(raw));
  } catch {
    return false;
  }
}

export function readSavedInspectorTab(storage?: Pick<Storage, "getItem"> | null): InspectorTab {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = target?.getItem(INSPECTOR_TAB_STORAGE_KEY) as InspectorTab | null;
    if (raw && VALID_INSPECTOR_TABS.has(raw)) {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return "info";
}

export function saveInspectorTab(tab: InspectorTab, storage?: Pick<Storage, "setItem"> | null): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return;
    const normalized: InspectorTab = tab === "terminal" ? "info" : tab;
    if (VALID_INSPECTOR_TABS.has(normalized)) {
      target.setItem(INSPECTOR_TAB_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore restricted storage environments
  }
}

let inMemoryWorkstreamSubTab: WorkstreamSubTab | null = null;

export function readSavedWorkstreamSubTab(
  storage?: Pick<Storage, "getItem"> | null,
): WorkstreamSubTab {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = target?.getItem(WORKSTREAM_LAST_SUBTAB_STORAGE_KEY) as WorkstreamSubTab | null;
    if (raw && VALID_WORKSTREAM_SUBTABS.has(raw)) {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return inMemoryWorkstreamSubTab ?? "brief";
}

export function saveWorkstreamSubTab(
  tab: WorkstreamSubTab,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  if (!VALID_WORKSTREAM_SUBTABS.has(tab)) return;
  inMemoryWorkstreamSubTab = tab;
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    target?.setItem(WORKSTREAM_LAST_SUBTAB_STORAGE_KEY, tab);
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Resolves which Workstream sub-tab to activate when switching to another workstream:
 * remembers the user's last selected sub-tab across switches, falling back to `"brief"`
 * only if switching from `"archive"` to a non-archived workstream or if the tab is invalid.
 */
export function resolveWorkstreamSubTabForSwitch(
  lastSubTab: WorkstreamSubTab | string | null | undefined,
  nextWorkstreamStatus?: "active" | "archived" | null,
): WorkstreamSubTab {
  if (!lastSubTab || !VALID_WORKSTREAM_SUBTABS.has(lastSubTab as WorkstreamSubTab)) {
    return "brief";
  }
  const typed = lastSubTab as WorkstreamSubTab;
  if (typed === "archive" && nextWorkstreamStatus !== "archived") {
    return "brief";
  }
  return typed;
}

let inMemoryWorkstreamListViewMode: WorkstreamListViewMode | null = null;

export function readSavedWorkstreamListViewMode(
  storage?: Pick<Storage, "getItem"> | null,
): WorkstreamListViewMode {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = target?.getItem(WORKSTREAM_LIST_VIEW_MODE_STORAGE_KEY);
    if (raw === "kanban" || raw === "list") {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return inMemoryWorkstreamListViewMode ?? "kanban";
}

export function saveWorkstreamListViewMode(
  mode: WorkstreamListViewMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  if (mode !== "kanban" && mode !== "list") return;
  inMemoryWorkstreamListViewMode = mode;
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    target?.setItem(WORKSTREAM_LIST_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore restricted storage environments
  }
}

// ---------------------------------------------------------------------------
// In-Memory Sidebar Scroll Retention Across Cmd+B Hide/Show
// ---------------------------------------------------------------------------

const sidebarScrollTopByTab = new Map<string, number>();

export function getSavedSidebarScrollTop(tab: string): number {
  return sidebarScrollTopByTab.get(tab) ?? 0;
}

export function saveSidebarScrollTop(tab: string, scrollTop: number): void {
  sidebarScrollTopByTab.set(tab, Math.max(0, Math.round(scrollTop)));
}

export function clearSidebarScrollTopMemory(): void {
  sidebarScrollTopByTab.clear();
}

// ---------------------------------------------------------------------------
// Bounded Per-Session RightInspector Pane State Retention Across Cmd+. Toggles
// ---------------------------------------------------------------------------

export interface InspectorSessionPaneState {
  lastPreviewSubTab?: "files" | "web";
  visitedDiff?: boolean;
  visitedFiles?: boolean;
  visitedSidechat?: boolean;
  visitedDeliverables?: boolean;
  openFilePath?: string | null;
  filesTreeCollapsed?: boolean;
  filesExpandedDirs?: Record<string, boolean>;
  diffMode?: InspectorDiffMode;
  diffSelectedWorkspaceKey?: string | null;
  diffSelectedCommitSha?: string | null;
  diffBaseRefOverrides?: Record<string, string>;
  webPreviewHistory?: { entries: string[]; index: number };
  sidechatActiveTabId?: string;
  sidechatShowDraftTab?: boolean;
}

const inspectorPaneStateMap = new Map<string, InspectorSessionPaneState>();

function normalizeInspectorStateKey(sessionId: string | null | undefined): string {
  const clean = sessionId?.trim();
  return clean ? clean : "__global__";
}

export function getInspectorPaneState(
  sessionId: string | null | undefined,
): InspectorSessionPaneState | null {
  const key = normalizeInspectorStateKey(sessionId);
  const existing = inspectorPaneStateMap.get(key);
  if (!existing) return null;
  inspectorPaneStateMap.delete(key);
  inspectorPaneStateMap.set(key, existing);
  return existing;
}

export function patchInspectorPaneState(
  sessionId: string | null | undefined,
  patch: Partial<InspectorSessionPaneState>,
): InspectorSessionPaneState {
  const key = normalizeInspectorStateKey(sessionId);
  const prev = inspectorPaneStateMap.get(key) ?? {};
  const merged: InspectorSessionPaneState = { ...prev, ...patch };
  if (inspectorPaneStateMap.has(key)) {
    inspectorPaneStateMap.delete(key);
  }
  inspectorPaneStateMap.set(key, merged);
  while (inspectorPaneStateMap.size > MAX_INSPECTOR_PANE_STATES) {
    const oldest = inspectorPaneStateMap.keys().next().value;
    if (oldest === undefined) break;
    inspectorPaneStateMap.delete(oldest);
  }
  return merged;
}

export function clearInspectorPaneStates(): void {
  inspectorPaneStateMap.clear();
  persistedDiffBaseRefMemory.clear();
}

// ---------------------------------------------------------------------------
// Persistent Per-Session / Repo+Branch Compare Base Ref Overrides
// (Global In-Memory Store + localStorage, bounded LRU)
// ---------------------------------------------------------------------------

const persistedDiffBaseRefMemory = new Map<string, string>();

export function normalizeDiffBaseRefWorkspaceKey(nodeId: string, worktreePath: string): string {
  const cleanNode = nodeId.trim();
  const rawPath = worktreePath.trim();
  const stripped = rawPath.replace(/[\\/]+$/, "");
  const cleanPath = stripped.length > 0 ? stripped : rawPath;
  return `${cleanNode}::${cleanPath}`;
}

export function buildDiffBaseRefRepoBranchKey(
  nodeId: string,
  repoPath: string,
  branchName: string,
): string {
  const cleanBranch = branchName.trim();
  return `repo::${normalizeDiffBaseRefWorkspaceKey(nodeId, repoPath)}::${cleanBranch}`;
}

function resolveDiffBaseRefStorage(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (storage !== undefined) return storage;
  return typeof localStorage !== "undefined" ? localStorage : null;
}

function readRawPersistedDiffBaseRefMap(
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (target) {
      const raw = target.getItem(INSPECTOR_DIFF_BASE_REF_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          let count = 0;
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === "string" && k.trim().length > 0 && v.trim().length > 0) {
              out[k] = v.trim();
              count += 1;
              if (count >= MAX_PERSISTED_MAP_KEYS) break;
            }
          }
        }
      }
    }
  } catch {
    // Ignore restricted storage environments
  }
  // When using default storage, overlay in-memory writes (supports restricted/SSR environments too)
  if (storage === undefined) {
    for (const [k, v] of persistedDiffBaseRefMemory.entries()) {
      out[k] = v;
    }
  }
  return out;
}

function writeRawPersistedDiffBaseRefMap(
  map: Readonly<Record<string, string>>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const entries = Object.entries(map).filter(
    ([k, v]) => k.trim().length > 0 && typeof v === "string" && v.trim().length > 0,
  );
  const bounded =
    entries.length > MAX_PERSISTED_MAP_KEYS
      ? entries.slice(entries.length - MAX_PERSISTED_MAP_KEYS)
      : entries;

  if (storage === undefined) {
    persistedDiffBaseRefMemory.clear();
    for (const [k, v] of bounded) {
      persistedDiffBaseRefMemory.set(k, v.trim());
    }
  }

  try {
    const target =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    if (!target) return;
    target.setItem(INSPECTOR_DIFF_BASE_REF_STORAGE_KEY, JSON.stringify(Object.fromEntries(bounded)));
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Reads all persisted Compare Base Ref overrides scoped to `sessionId` (plus repo+branch fallbacks),
 * hydrating from both global in-memory store and `localStorage`.
 */
export function readSavedDiffBaseRefOverrides(
  sessionId: string | null | undefined,
  storage?: Pick<Storage, "getItem"> | null,
): Record<string, string> {
  const sessionPrefix = `${normalizeInspectorStateKey(sessionId)}::`;
  const rawMap = readRawPersistedDiffBaseRefMap(storage);
  const scoped: Record<string, string> = {};

  for (const [fullKey, ref] of Object.entries(rawMap)) {
    if (fullKey.startsWith(sessionPrefix)) {
      const innerKey = fullKey.slice(sessionPrefix.length);
      if (innerKey) scoped[innerKey] = ref;
    } else if (fullKey.startsWith("repo::")) {
      scoped[fullKey] = ref;
    }
  }

  // Merge in-memory InspectorSessionPaneState overrides when using default storage
  if (storage === undefined) {
    const mem = getInspectorPaneState(sessionId)?.diffBaseRefOverrides;
    if (mem) {
      for (const [k, v] of Object.entries(mem)) {
        if (k.trim() && v.trim()) {
          scoped[k] = v.trim();
        }
      }
    }
  }

  return scoped;
}

/**
 * Persists a user-selected Compare Base Ref override synchronously into both the global in-memory
 * store and `localStorage` so switching Diff sub-tabs, switching Inspector panels, closing/reopening
 * the Inspector, or reloading the page preserves the chosen baseline.
 */
export function saveDiffBaseRefOverride(
  sessionId: string | null | undefined,
  workspaceKey: string,
  baseRef: string,
  opts?: {
    repoBranchKey?: string | null;
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
  },
): Record<string, string> {
  const cleanKey = workspaceKey.trim();
  const cleanRef = baseRef.trim();
  const storage = opts?.storage;
  if (!cleanKey || !cleanRef) {
    return readSavedDiffBaseRefOverrides(sessionId, storage);
  }

  const sessionPrefix = `${normalizeInspectorStateKey(sessionId)}::`;
  const fullKey = `${sessionPrefix}${cleanKey}`;
  const rawMap = readRawPersistedDiffBaseRefMap(storage);
  // Refresh LRU position by deleting and re-inserting
  delete rawMap[fullKey];
  rawMap[fullKey] = cleanRef;

  const repoBranchKey = opts?.repoBranchKey?.trim();
  if (repoBranchKey && repoBranchKey.startsWith("repo::")) {
    delete rawMap[repoBranchKey];
    rawMap[repoBranchKey] = cleanRef;
  }

  writeRawPersistedDiffBaseRefMap(rawMap, storage);

  const nextScoped = readSavedDiffBaseRefOverrides(sessionId, storage);
  if (storage === undefined) {
    patchInspectorPaneState(sessionId, { diffBaseRefOverrides: nextScoped });
  }
  return nextScoped;
}

/**
 * Removes an invalidated Compare Base Ref override from both the global in-memory store
 * and `localStorage` so the UI cleanly falls back to the repository's default baseline.
 */
export function removeDiffBaseRefOverride(
  sessionId: string | null | undefined,
  workspaceKey: string,
  opts?: {
    repoBranchKey?: string | null;
    storage?: Pick<Storage, "getItem" | "setItem"> | null;
  },
): Record<string, string> {
  const cleanKey = workspaceKey.trim();
  const storage = opts?.storage;
  const sessionPrefix = `${normalizeInspectorStateKey(sessionId)}::`;
  const rawMap = readRawPersistedDiffBaseRefMap(storage);

  if (cleanKey) {
    delete rawMap[`${sessionPrefix}${cleanKey}`];
  }
  const repoBranchKey = opts?.repoBranchKey?.trim();
  if (repoBranchKey && repoBranchKey.startsWith("repo::")) {
    delete rawMap[repoBranchKey];
  }

  writeRawPersistedDiffBaseRefMap(rawMap, storage);

  if (storage === undefined) {
    const prevPane = getInspectorPaneState(sessionId);
    if (prevPane?.diffBaseRefOverrides) {
      const nextPaneMap = { ...prevPane.diffBaseRefOverrides };
      if (cleanKey) delete nextPaneMap[cleanKey];
      if (repoBranchKey) delete nextPaneMap[repoBranchKey];
      patchInspectorPaneState(sessionId, { diffBaseRefOverrides: nextPaneMap });
    }
  }

  return readSavedDiffBaseRefOverrides(sessionId, storage);
}

export function clearSavedDiffBaseRefOverrides(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): void {
  if (storage === undefined) {
    persistedDiffBaseRefMemory.clear();
  }
  try {
    resolveDiffBaseRefStorage(storage)?.removeItem(INSPECTOR_DIFF_BASE_REF_STORAGE_KEY);
  } catch {
    // Ignore restricted storage environments
  }
}
