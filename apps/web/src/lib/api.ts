import { classifyHubNetwork } from "./platform.js";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export interface NodeSummary {
  id: string;
  name: string;
  platform: "linux" | "darwin" | "win32";
  arch: string;
  status: string;
  lastHeartbeat: number;
  allowedRoots?: string[];
  capabilities: {
    acpProviders: string[];
    herdrCore: boolean;
    agentBrowser: boolean;
    osSandbox: string;
    cow: string;
  };
}

export interface BotSummary {
  id: string;
  name: string;
  slug?: string;
  defaultNodeId: string;
  defaultProvider: string;
  defaultModel: string;
  defaultEffort: string;
  permissionPolicy: string;
  acpPermissionPolicy?: "auto_l1" | "strict_ask" | "bypass";
  maxDelegationDepth?: number;
  tokenBudgetPerRoot?: number;
  homeDir: string;
  enabledSkills?: string[];
  skillPacks?: string[];
  mcpServers?: Array<{ type: string; name: string; url?: string; command?: string; args?: string[] }>;
  updatedAt?: number;
}

export interface SessionSummary {
  id: string;
  botId: string;
  nodeId: string;
  parentSessionId?: string | null;
  rootSessionId?: string;
  delegationDepth?: number;
  title?: string | null;
  archived?: boolean;
  pinned?: boolean;
  firstUserPreview?: string | null;
  lastMessagePreview?: string | null;
  source?: string | null;
  projectId?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  provider: string;
  model: string;
  effort: string;
  generation: number;
  status: string;
  turnCount: number;
  stepCount?: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  nodeId: string;
  repoPath: string;
  defaultBranch: string;
  defaultBotId?: string | null;
  nodeName?: string;
  nodePlatform?: "linux" | "darwin" | "win32";
  nodeOnline?: boolean;
  activeSessionCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorktreeStatusFile {
  path: string;
  origPath?: string;
  stagedStatus: string;
  unstagedStatus: string;
  untracked: boolean;
}

export interface WorktreeStatus {
  worktreePath: string;
  branch: string;
  headOid?: string;
  upstream?: string;
  detached?: boolean;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  clean: boolean;
  files: WorktreeStatusFile[];
}

export interface WorktreeLiveDiffResponse {
  diff: string;
  mode: "working_tree" | "staged" | "vs_base";
  baseRef?: string;
  truncated?: boolean;
}

export interface GitRepoCandidate {
  name: string;
  repoPath: string;
  defaultBranch: string;
}

export interface ProviderModelEntry {
  id: string;
  label: string;
  contextWindowTokens?: number;
}

export interface ProviderCatalogEntry {
  id: string;
  label: string;
  defaultModel: string;
  models: ProviderModelEntry[];
  availableOnNodes: string[];
}

export interface LatestUpdateFeedResponse {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, unknown>;
  releaseUrl?: string;
  cached?: boolean;
  fetchedAt?: number;
}

export interface PtyTerminalSummary {
  name: string;
  address?: string;
  cwd?: string;
  command?: string;
  pid?: number;
  status: string;
  backend?: "herdr" | "builtin";
}

export interface PtyListResponse {
  available: boolean;
  backend: "herdr" | "builtin";
  herdrAvailable: boolean;
  defaultShell: string[];
  defaultCwd: string;
  terminals: PtyTerminalSummary[];
}

export interface SessionSearchHit {
  sessionId: string;
  botId?: string;
  sessionTitle?: string | null;
  turnIndex?: number;
  role: string;
  content: string;
  snippet?: string;
}

export interface DurableEventRecord {
  seq: number;
  eventId: string;
  sessionId: string;
  turnIndex: number;
  generation: number;
  kind: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface SkillDraftRecord {
  id: string;
  kind: "skill" | "invariant" | "bot_blueprint";
  sourceSession: string;
  title: string;
  contentMd: string;
  status: "proposed" | "approved" | "rejected" | "applied";
  createdAt: number;
  reviewedAt?: number | null;
}

export interface PendingApprovalRecord {
  approvalId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  sessionTitle: string | null;
  toolName: string;
  summary: string;
  commandPreview?: string;
  level: string;
  source?: string;
  rawInput?: unknown;
  createdAt: number;
}

export interface FailedJobRecord {
  jobId: string;
  runId: string;
  sessionId: string;
  botId: string;
  nodeId: string;
  sessionTitle: string | null;
  errorText: string | null;
  finishedAt: number | null;
  createdAt: number;
}

export interface InboxPayload {
  generatedAt: number;
  pendingApprovals: PendingApprovalRecord[];
  pendingDrafts: SkillDraftRecord[];
  offlineNodes: NodeSummary[];
  failedJobs: FailedJobRecord[];
  totalCount: number;
}

export interface CronJobRecord {
  id: string;
  name: string;
  cronExpr: string;
  timezone?: string;
  kind: "turn" | "compaction" | "webhook_ping";
  botId?: string;
  sessionId?: string;
  cwd?: string;
  prompt?: string;
  enabled: boolean;
  lastRunAt?: number | null;
  createdAt: number;
}

export interface KnowledgeFileNode {
  path: string;
  name: string;
  kind: "soul" | "invariants" | "skill" | "reference";
  scope: "bot" | "global" | "external";
  exists: boolean;
  editable: boolean;
  deletable: boolean;
  byteSize?: number;
  description?: string;
}

export interface ExternalSkillNode extends KnowledgeFileNode {
  scope: "external";
  editable: false;
  deletable: false;
}

export interface InvariantsBudget {
  lineCount: number;
  maxLines: number;
  byteSize: number;
  maxBytes: number;
}

export interface KnowledgeCommitSummary {
  oid: string;
  shortOid: string;
  subject: string;
  authoredAt?: string;
}

export interface KnowledgeTreeResponse {
  botSlug?: string;
  files: KnowledgeFileNode[];
  globalFiles: KnowledgeFileNode[];
  externalSkills?: ExternalSkillNode[];
  invariantsBudget?: InvariantsBudget;
  globalInvariantsBudget?: InvariantsBudget;
}

export interface KnowledgeFileReadResult {
  path: string;
  content: string;
  exists: boolean;
  scope: "bot" | "global" | "external";
  kind: "soul" | "invariants" | "skill" | "reference";
  editable: boolean;
  deletable: boolean;
  commits: KnowledgeCommitSummary[];
}

export interface KnowledgeFileWriteResult {
  path: string;
  commitOid: string;
  byteSize: number;
  changed: boolean;
}

export interface UploadedArtifactRef {
  artifactId: string;
  mime: string;
  byteSize: number;
  sha256: string;
  filename?: string;
  downloadUrl?: string;
}

export interface ObservatoryOverview {
  generatedAt: number;
  tokens: {
    totalInput: number;
    totalCached: number;
    totalOutput: number;
    cacheHitRatio: number;
  };
  sessions: { total: number; byStatus: Record<string, number> };
  jobs: { total: number; byState: Record<string, number> };
  drafts: { proposed: number; applied: number; rejected: number };
  toolStats: Array<{
    toolName: string;
    calls: number;
    errors: number;
    avgDurationMs: number;
    maxDurationMs: number;
  }>;
  nodes: NodeSummary[];
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "hunk" | "meta";
  lineNo: string;
  text: string;
}

export interface SavedHubBookmark {
  id: string;
  name: string;
  hubUrl: string;
  profile?: string;
  lastConnectedAt?: number;
}

export interface PanelSizePrefs {
  sidebarPx?: number;
  inspectorPx?: number;
}

/**
 * Coalesces rapid burst triggers (e.g. durable WS events during multi-tool turns)
 * into a single invocation after `delayMs` of quiet, preventing HTTP refresh storms.
 */
export function createDebouncedScheduler(
  fn: () => void,
  delayMs = 250,
): { schedule: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule() {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

const HUB_URL_STORAGE_KEY = "nous_hub_base_url";
const SAVED_HUBS_STORAGE_KEY = "nous_saved_hubs_v1";
const THEME_STORAGE_KEY = "nous_cockpit_theme";
const TOKEN_STORAGE_KEY = "nous_hub_api_token";
const PANEL_SIZE_STORAGE_KEY = "nous_panel_sizes_v1";

export function loadPersistedHubUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const val = window.localStorage.getItem(HUB_URL_STORAGE_KEY)?.trim();
    if (val && (val.startsWith("http://") || val.startsWith("https://"))) {
      return val.replace(/\/$/, "");
    }
  } catch {
    // localStorage may be unavailable
  }
  return null;
}

export function savePersistedHubUrl(url: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url?.trim().replace(/\/$/, "");
    if (clean) {
      window.localStorage.setItem(HUB_URL_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(HUB_URL_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export function loadSavedHubs(): SavedHubBookmark[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(SAVED_HUBS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SavedHubBookmark =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as SavedHubBookmark).hubUrl === "string" &&
          typeof (item as SavedHubBookmark).name === "string",
      )
      .map((item) => ({
        ...item,
        hubUrl: item.hubUrl.trim().replace(/\/$/, ""),
      }));
  } catch {
    return [];
  }
}

export function saveSavedHub(
  bookmark: Omit<SavedHubBookmark, "id"> & { id?: string },
): SavedHubBookmark[] {
  const cleanUrl = bookmark.hubUrl.trim().replace(/\/$/, "");
  if (!cleanUrl) return loadSavedHubs();
  const existing = loadSavedHubs();
  const idx = existing.findIndex(
    (h) => (bookmark.id && h.id === bookmark.id) || h.hubUrl === cleanUrl,
  );
  const entry: SavedHubBookmark = {
    id: bookmark.id || (idx >= 0 ? existing[idx]!.id : `hub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`),
    name: bookmark.name.trim() || deriveHubDisplayName(cleanUrl),
    hubUrl: cleanUrl,
    ...(bookmark.profile ? { profile: bookmark.profile } : {}),
    lastConnectedAt: bookmark.lastConnectedAt ?? Date.now(),
  };
  const next =
    idx >= 0
      ? existing.map((item, i) => (i === idx ? { ...item, ...entry } : item))
      : [entry, ...existing].slice(0, 12);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SAVED_HUBS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}

export function removeSavedHub(idOrUrl: string): SavedHubBookmark[] {
  const clean = idOrUrl.trim().replace(/\/$/, "");
  const next = loadSavedHubs().filter((h) => h.id !== idOrUrl && h.hubUrl !== clean);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SAVED_HUBS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}

export function deriveHubDisplayName(hubUrl: string): string {
  try {
    const u = new URL(hubUrl);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      return `本机 Hub (${u.port || "8787"})`;
    }
    return u.host;
  } catch {
    return hubUrl;
  }
}

export function loadPanelSizePrefs(): PanelSizePrefs {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PANEL_SIZE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PanelSizePrefs;
    return {
      ...(typeof parsed.sidebarPx === "number" && parsed.sidebarPx >= 200 && parsed.sidebarPx <= 400
        ? { sidebarPx: parsed.sidebarPx }
        : {}),
      ...(typeof parsed.inspectorPx === "number" && parsed.inspectorPx >= 320 && parsed.inspectorPx <= 900
        ? { inspectorPx: parsed.inspectorPx }
        : {}),
    };
  } catch {
    return {};
  }
}

export function savePanelSizePrefs(prefs: PanelSizePrefs): void {
  if (typeof window === "undefined") return;
  try {
    const current = loadPanelSizePrefs();
    window.localStorage.setItem(
      PANEL_SIZE_STORAGE_KEY,
      JSON.stringify({ ...current, ...prefs }),
    );
  } catch {
    // ignore
  }
}

export function resolveEffectiveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

export function loadPersistedThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "light";
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "dark" || stored === "light" || stored === "system") return stored;
  } catch {
    // ignore
  }
  return "light";
}

export function savePersistedThemePreference(pref: ThemePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // ignore
  }
}

export function loadPersistedTheme(): ResolvedTheme {
  return resolveEffectiveTheme(loadPersistedThemePreference());
}

export function savePersistedTheme(theme: ThemePreference): void {
  savePersistedThemePreference(theme);
}

export function defaultHubBaseUrl(): string {
  const saved = loadPersistedHubUrl();
  if (saved) return saved;
  if (typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    return window.location.origin;
  }
  return "http://127.0.0.1:8787";
}

/**
 * Returns true only for plaintext HTTP over a public/non-private network.
 * Loopback (`127.0.0.1`/`localhost`), RFC1918 LAN (`10/8`, `172.16/12`, `192.168/16`),
 * Tailscale CGNAT (`100.64/10`), and HTTPS return false.
 */
export function isInsecureRemoteHttp(baseUrl: string): boolean {
  return classifyHubNetwork(baseUrl) === "public_http";
}

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "HubApiError";
  }
}

let inMemoryHubToken: string | null = null;

export function getHubApiToken(): string | null {
  if (inMemoryHubToken) return inMemoryHubToken;
  if (typeof window !== "undefined") {
    try {
      const stored = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
      if (stored) {
        inMemoryHubToken = stored;
        return stored;
      }
    } catch {
      // sessionStorage may be unavailable
    }
  }
  return null;
}

export function setHubApiToken(token: string | null): void {
  const clean = token?.trim() || null;
  inMemoryHubToken = clean;
  if (typeof window !== "undefined") {
    try {
      if (clean) {
        window.sessionStorage.setItem(TOKEN_STORAGE_KEY, clean);
      } else {
        window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }
}

export function isCrossOriginHub(baseUrl: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return new URL(baseUrl).origin !== window.location.origin;
  } catch {
    return true;
  }
}

export function toWsUrl(baseUrl: string, path: string, token?: string | null): string {
  const clean = baseUrl.replace(/\/$/, "");
  const wsBase = clean.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
  const fullPath = path.startsWith("/") ? path : `/${path}`;
  if (token?.trim()) {
    const sep = fullPath.includes("?") ? "&" : "?";
    return `${wsBase}${fullPath}${sep}token=${encodeURIComponent(token.trim())}`;
  }
  return `${wsBase}${fullPath}`;
}

/**
 * Scales browser `<canvas>` client pointer coordinates into exact remote Chrome
 * device pixels using the JPEG frame's `metadata.deviceWidth` & `deviceHeight`.
 */
export function scaleCanvasPoint(params: {
  clientX: number;
  clientY: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  deviceWidth: number;
  deviceHeight: number;
}): { x: number; y: number } {
  if (params.rectWidth <= 0 || params.rectHeight <= 0) {
    return { x: 0, y: 0 };
  }
  const rx = Math.max(0, Math.min(1, (params.clientX - params.rectLeft) / params.rectWidth));
  const ry = Math.max(0, Math.min(1, (params.clientY - params.rectTop) / params.rectHeight));
  return {
    x: Math.round(rx * params.deviceWidth),
    y: Math.round(ry * params.deviceHeight),
  };
}

export function parseUnifiedDiff(rawDiff: string): DiffLine[] {
  if (!rawDiff.trim()) return [];
  const lines = rawDiff.split(/\r?\n/);
  const result: DiffLine[] = [];
  let lineNum = 0;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      const m = /\+(\d+)/.exec(line);
      lineNum = m ? Number(m[1]) - 1 : 0;
      result.push({ kind: "hunk", lineNo: "@@", text: line });
    } else if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      result.push({ kind: "meta", lineNo: "", text: line });
    } else if (line.startsWith("+")) {
      lineNum += 1;
      result.push({ kind: "add", lineNo: String(lineNum), text: line });
    } else if (line.startsWith("-")) {
      result.push({ kind: "del", lineNo: "-", text: line });
    } else {
      lineNum += 1;
      result.push({ kind: "context", lineNo: String(lineNum), text: line });
    }
  }
  return result;
}

/**
 * Exchanges a Hub API token for an HttpOnly SameSite=Strict session cookie.
 * Keeps token in session memory only when talking cross-origin (e.g. Tauri desktop / dev server).
 */
export async function authenticateHubSession(baseUrl: string, token: string): Promise<void> {
  const clean = token.trim();
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/auth/session`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: clean }),
  });
  if (!res.ok) {
    throw new HubApiError(
      res.status,
      res.status === 401 ? "API Token 无效，请核对后重试" : `认证失败 (HTTP ${res.status})`,
    );
  }
  if (isCrossOriginHub(baseUrl)) {
    setHubApiToken(clean);
  } else {
    setHubApiToken(null);
  }
}

export async function logoutHubSession(baseUrl: string): Promise<void> {
  setHubApiToken(null);
  try {
    await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/auth/session`, {
      method: "DELETE",
      credentials: "include",
    });
  } catch {
    // ignore network error on disconnect
  }
}

export async function uploadArtifact(
  baseUrl: string,
  file: Blob,
  opts?: { filename?: string; sessionId?: string },
): Promise<UploadedArtifactRef> {
  const token = getHubApiToken();
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/v1/artifacts`, {
    method: "POST",
    credentials: "include",
    headers: {
      "content-type": file.type || "application/octet-stream",
      ...(opts?.sessionId ? { "x-session-id": opts.sessionId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: file,
  });
  if (!res.ok) {
    throw new HubApiError(res.status, `附件上传失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    artifact: { id: string; mimeType: string; byteSize: number; sha256: string };
    downloadUrl?: string;
  };
  return {
    artifactId: data.artifact.id,
    mime: data.artifact.mimeType,
    byteSize: data.artifact.byteSize,
    sha256: data.artifact.sha256,
    ...(opts?.filename ? { filename: opts.filename } : {}),
    ...(data.downloadUrl ? { downloadUrl: data.downloadUrl } : {}),
  };
}

export async function hubFetch<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const token = getHubApiToken();
  const hasBody = init?.body !== undefined && init?.body !== null;
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}${path}`, {
    ...init,
    credentials: "include",
    headers: {
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errObj = json as { message?: string; error?: string };
    throw new HubApiError(
      res.status,
      errObj.message ?? errObj.error ?? `HTTP ${res.status}`,
      errObj.error,
    );
  }
  return json as T;
}

export function formatPlatformShort(platform: string): string {
  if (platform === "darwin") return "Mac";
  if (platform === "win32") return "Win";
  return "Linux";
}

export function formatPlatformFull(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  return "Linux";
}

/**
 * Formats a node label cleanly without redundant nested parentheses (P2-9):
 * e.g. `"MacBook Pro (dev_mac)"` on `darwin` -> `"MacBook Pro · macOS"`.
 */
export function formatNodeDisplay(
  node: Pick<NodeSummary, "name" | "platform"> & { id?: string },
): string {
  let cleanName = node.name.trim();
  if (node.id) {
    const idSuffix = `(${node.id})`;
    if (cleanName.endsWith(idSuffix) && cleanName.length > idSuffix.length + 1) {
      cleanName = cleanName.slice(0, -idSuffix.length).trim();
    }
  }
  // Strip redundant trailing platform tag or slug parenthetical like "(host_mac)" / "(Mac)"
  cleanName =
    cleanName
      .replace(/\s*\((?:Mac|macOS|Win|Windows|Linux|[a-z0-9][a-z0-9._-]{1,32})\)\s*$/i, "")
      .trim() || node.name.trim();
  return `${cleanName} · ${formatPlatformFull(node.platform)}`;
}

/**
 * Produces a clean human-readable display title for a session (P0-10),
 * never falling back to a misleading "新对话" when turns already exist.
 */
export function getSessionDisplayTitle(
  session: Pick<SessionSummary, "id" | "title" | "firstUserPreview" | "branchName" | "turnCount">,
  botName?: string,
): string {
  const title = session.title?.trim();
  if (title) return title;
  const preview = session.firstUserPreview?.trim();
  if (preview) {
    return preview.length > 42 ? `${preview.slice(0, 42)}…` : preview;
  }
  if (session.branchName?.trim()) return session.branchName.trim();
  if (session.turnCount === 0) return botName ? `${botName} · 新对话` : "新对话";
  return botName ? `${botName} · ${session.id.slice(0, 8)}` : session.id.slice(0, 12);
}

export function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function formatCompactNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}
