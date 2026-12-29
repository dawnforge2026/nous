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
export const WORKSTREAM_LAST_SUBTAB_STORAGE_KEY = "nous.workstream.lastSubTab";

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
}
