import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { hubFetch, type NodeSummary } from "./api.js";
import {
  getDesktopRuntimeInfo,
  isTauriDesktop,
  openExternalUrl,
  type DesktopRuntimeInfo,
} from "./tauri-bridge.js";

export const LINK_OPEN_POLICY_STORAGE_KEY = "nous.ui.linkOpenPolicy";
export const NODE_SSH_HOST_ALIASES_STORAGE_KEY = "nous.ui.nodeSshHostAliases";
export const LINK_POLICY_CHANGED_EVENT = "nous:link-policy-changed";
export const NODE_SSH_ALIASES_CHANGED_EVENT = "nous:node-ssh-aliases-changed";
export const NODE_PROXY_TICKET_QUERY_PARAM = "__nous_proxy_ticket";

export type LinkOpenPolicy = "system_browser" | "builtin_for_dev_preview";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface ActiveLinkContext {
  hubUrl: string;
  activeNodeId: string | null;
  activeNodeName?: string | null;
  isLocalNode: boolean;
}

export interface ResolvedLinkTarget {
  originalUrl: string;
  targetUrl: string;
  isLocalhostUrl: boolean;
  isRemoteProxied: boolean;
  proxyPort?: number;
  proxyNodeId?: string;
  proxyNodeName?: string;
}

export interface HubProxyUrlMeta {
  nodeId: string;
  port: number;
  subPath: string;
  hasTicket: boolean;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

export function loadLinkOpenPolicy(storage: StorageLike | null = getDefaultStorage()): LinkOpenPolicy {
  try {
    const raw = storage?.getItem(LINK_OPEN_POLICY_STORAGE_KEY);
    if (raw === "builtin_for_dev_preview" || raw === "system_browser") {
      return raw;
    }
  } catch {
    // Fallback to default
  }
  return "system_browser";
}

export function saveLinkOpenPolicy(
  policy: LinkOpenPolicy,
  storage: StorageLike | null = getDefaultStorage(),
  opts?: { dispatch?: boolean },
): LinkOpenPolicy {
  const normalized: LinkOpenPolicy =
    policy === "builtin_for_dev_preview" ? "builtin_for_dev_preview" : "system_browser";
  try {
    storage?.setItem(LINK_OPEN_POLICY_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota errors
  }
  cachedPolicySnapshot = normalized;
  notifyPolicyListeners();
  if (opts?.dispatch !== false && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(LINK_POLICY_CHANGED_EVENT, { detail: normalized }));
  }
  return normalized;
}

export function loadNodeSshHostAliases(
  storage: StorageLike | null = getDefaultStorage(),
): Record<string, string> {
  try {
    const raw = storage?.getItem(NODE_SSH_HOST_ALIASES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") {
        const clean = v.trim();
        if (clean && !/[\s\x00-\x1f\x7f]/.test(clean)) {
          out[k] = clean;
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveNodeSshHostAlias(
  nodeId: string,
  sshHost: string,
  storage: StorageLike | null = getDefaultStorage(),
  opts?: { dispatch?: boolean },
): Record<string, string> {
  const current = loadNodeSshHostAliases(storage);
  const next = { ...current };
  const cleanHost = sshHost.trim();
  if (!cleanHost) {
    delete next[nodeId];
  } else if (!/[\s\x00-\x1f\x7f]/.test(cleanHost)) {
    next[nodeId] = cleanHost;
  }
  try {
    storage?.setItem(NODE_SSH_HOST_ALIASES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  cachedSshAliasesSnapshot = next;
  notifySshAliasListeners();
  if (opts?.dispatch !== false && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(NODE_SSH_ALIASES_CHANGED_EVENT, { detail: next }));
  }
  return next;
}

export function getNodeSshHostAlias(
  nodeId: string | null | undefined,
  storage: StorageLike | null = getDefaultStorage(),
): string | null {
  if (!nodeId) return null;
  const aliases = loadNodeSshHostAliases(storage);
  return aliases[nodeId] ?? null;
}

/**
 * Constructs a `vscode://vscode-remote/ssh-remote+<host><path>[:line]` URI for opening
 * remote node files directly in VS Code Remote-SSH.
 */
export function buildVscodeRemoteSshUri(
  sshHost: string,
  absPath: string,
  line?: number,
): string | null {
  const cleanHost = sshHost.trim();
  const cleanPath = absPath.trim().replace(/\\/g, "/");
  if (!cleanHost || /[\s\x00-\x1f\x7f]/.test(cleanHost)) return null;
  if (!cleanPath || /[\x00-\x1f\x7f]/.test(cleanPath)) return null;
  const leadingPath = cleanPath.startsWith("/") ? cleanPath : `/${cleanPath}`;
  const encodedPath = leadingPath
    .split("/")
    .map((seg, idx) => (idx === 0 ? seg : encodeURIComponent(seg)))
    .join("/");
  const lineSuffix =
    typeof line === "number" && Number.isFinite(line) && line >= 1
      ? `:${Math.trunc(line)}`
      : "";
  return `vscode://vscode-remote/ssh-remote+${encodeURIComponent(cleanHost)}${encodedPath}${lineSuffix}`;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

/**
 * Parses an `http(s)://localhost:<port>/...` or `127.0.0.1:<port>/...` URL when port is
 * in the non-privileged proxyable range `1024..65535`.
 */
export function parseLoopbackHttpUrl(
  rawUrl: string,
): { url: URL; port: number; pathAndQuery: string; hash: string } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHostname(parsed.hostname)) return null;
    if (!parsed.port || !/^\d+$/.test(parsed.port)) return null;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    const pathname = parsed.pathname || "/";
    return {
      url: parsed,
      port,
      pathAndQuery: `${pathname}${parsed.search}`,
      hash: parsed.hash,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves a URL emitted by an Agent:
 * - If the URL targets `localhost:<port>` / `127.0.0.1:<port>` (1024..65535) AND the active
 *   session runs on a remote node (`!isLocalNode`), rewrites it to the Hub reverse proxy URL
 *   (`<hubUrl>/api/v1/nodes/<activeNodeId>/proxy/<port>/...`).
 * - Otherwise preserves the direct URL unchanged.
 */
export function resolveAgentLinkUrl(
  rawUrl: string,
  ctx: {
    hubUrl?: string;
    activeNodeId?: string | null;
    activeNodeName?: string | null;
    isLocalNode?: boolean;
    proxyTicket?: string | null;
  },
): ResolvedLinkTarget {
  const trimmed = rawUrl.trim();

  // Never double-wrap a URL that is already a Hub remote-node proxy URL (even when Hub runs on 127.0.0.1/localhost)
  const existingProxy = parseHubProxyUrlMeta(trimmed);
  if (existingProxy) {
    let targetUrl = trimmed;
    if (ctx.proxyTicket?.trim() && !existingProxy.hasTicket) {
      try {
        const parsed = new URL(trimmed);
        parsed.searchParams.set(NODE_PROXY_TICKET_QUERY_PARAM, ctx.proxyTicket.trim());
        targetUrl = parsed.toString();
      } catch {
        // keep trimmed
      }
    }
    const matchedNodeName =
      ctx.activeNodeId?.trim() === existingProxy.nodeId
        ? (ctx.activeNodeName?.trim() || existingProxy.nodeId)
        : existingProxy.nodeId;
    return {
      originalUrl: trimmed,
      targetUrl,
      isLocalhostUrl: true,
      isRemoteProxied: true,
      proxyPort: existingProxy.port,
      proxyNodeId: existingProxy.nodeId,
      proxyNodeName: matchedNodeName,
    };
  }

  const loopback = parseLoopbackHttpUrl(trimmed);
  if (!loopback) {
    return {
      originalUrl: trimmed,
      targetUrl: trimmed,
      isLocalhostUrl: false,
      isRemoteProxied: false,
    };
  }

  const isLocal = ctx.isLocalNode !== false;
  const cleanHubUrl = (ctx.hubUrl ?? "").trim().replace(/\/+$/, "");
  const nodeId = ctx.activeNodeId?.trim() || "";

  if (isLocal || !cleanHubUrl || !nodeId) {
    return {
      originalUrl: trimmed,
      targetUrl: trimmed,
      isLocalhostUrl: true,
      isRemoteProxied: false,
      proxyPort: loopback.port,
    };
  }

  const basePath = `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy/${loopback.port}`;
  const pathPart = loopback.url.pathname || "/";
  const searchParams = new URLSearchParams(loopback.url.search);
  if (ctx.proxyTicket?.trim()) {
    searchParams.set(NODE_PROXY_TICKET_QUERY_PARAM, ctx.proxyTicket.trim());
  }
  const queryStr = searchParams.toString();
  const targetUrl = `${cleanHubUrl}${basePath}${pathPart}${queryStr ? `?${queryStr}` : ""}${loopback.hash}`;

  return {
    originalUrl: trimmed,
    targetUrl,
    isLocalhostUrl: true,
    isRemoteProxied: true,
    proxyPort: loopback.port,
    proxyNodeId: nodeId,
    proxyNodeName: ctx.activeNodeName?.trim() || nodeId,
  };
}

/**
 * Recognizes a Hub remote-node proxy URL (`/api/v1/nodes/:nodeId/proxy/:port/...`).
 */
export function parseHubProxyUrlMeta(rawUrl: string): HubProxyUrlMeta | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const m = /^\/api\/v1\/nodes\/([^/]+)\/proxy\/(\d{4,5})(\/.*)?$/.exec(parsed.pathname);
    if (!m) return null;
    const nodeId = decodeURIComponent(m[1]!);
    const port = Number(m[2]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    return {
      nodeId,
      port,
      subPath: m[3] || "/",
      hasTicket: parsed.searchParams.has(NODE_PROXY_TICKET_QUERY_PARAM),
    };
  } catch {
    return null;
  }
}

/**
 * Decides whether a left-click on `rawUrl` opens in the system browser or the built-in
 * Inspector Webpage Preview tab according to the user's `LinkOpenPolicy`.
 */
export function decideLinkOpenTarget(
  rawUrl: string,
  policy: LinkOpenPolicy,
): "system_browser" | "builtin_preview" {
  if (policy === "builtin_for_dev_preview") {
    if (parseLoopbackHttpUrl(rawUrl) !== null || parseHubProxyUrlMeta(rawUrl) !== null) {
      return "builtin_preview";
    }
    try {
      const parsed = new URL(rawUrl.trim());
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        isLoopbackHostname(parsed.hostname)
      ) {
        return "builtin_preview";
      }
    } catch {
      // ignore
    }
  }
  return "system_browser";
}

function normalizePlatform(raw?: string | null): "darwin" | "win32" | "linux" | null {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "macos" || lower === "darwin" || lower.includes("mac")) return "darwin";
  if (lower === "windows" || lower === "win32" || lower.includes("win")) return "win32";
  if (lower === "linux" || (lower.includes("linux") && !lower.includes("android"))) return "linux";
  return null;
}

function normalizeHostname(raw?: string | null): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.local\.?$/i, "")
    .replace(/\.$/, "");
}

/**
 * Determines whether `node` is the same local machine as the user's current client.
 */
export function inferIsLocalNode(
  node: Pick<NodeSummary, "id" | "name" | "platform"> | null | undefined,
  opts: {
    desktopInfo?: Pick<DesktopRuntimeInfo, "platform" | "hostname"> | null;
    hubUrl?: string;
    browserPlatform?: string | null;
  } = {},
): boolean {
  if (!node) return true;

  if (opts.desktopInfo) {
    const localPlatform = normalizePlatform(opts.desktopInfo.platform);
    const nodePlatform = normalizePlatform(node.platform);
    if (!localPlatform || !nodePlatform || localPlatform !== nodePlatform) return false;
    const localHost = normalizeHostname(opts.desktopInfo.hostname);
    if (!localHost) return false;
    return (
      normalizeHostname(node.name) === localHost || normalizeHostname(node.id) === localHost
    );
  }

  if (opts.hubUrl) {
    try {
      const parsedHub = new URL(opts.hubUrl);
      if (!isLoopbackHostname(parsedHub.hostname)) {
        return false;
      }
    } catch {
      // ignore
    }
  }

  const browserPlat =
    normalizePlatform(opts.browserPlatform) ??
    (typeof navigator !== "undefined"
      ? normalizePlatform(navigator.platform || navigator.userAgent)
      : null);
  const nodePlat = normalizePlatform(node.platform);
  if (browserPlat && nodePlat && browserPlat !== nodePlat) {
    return false;
  }

  return true;
}

// ---------- In-memory proxy ticket cache & system-browser launcher ----------

const proxyTicketCache = new Map<string, { ticket: string; expiresAt: number }>();

export async function mintNodeProxyTicket(
  hubUrl: string,
  nodeId: string,
  port: number,
): Promise<{ ticket: string; expiresAt: number } | null> {
  const cleanHubUrl = hubUrl.trim().replace(/\/+$/, "");
  if (!cleanHubUrl || !nodeId || !Number.isInteger(port) || port < 1024 || port > 65535) {
    return null;
  }
  const cacheKey = `${cleanHubUrl}|${nodeId}|${port}`;
  const cached = proxyTicketCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > 120_000) {
    return cached;
  }
  try {
    const res = await hubFetch<{ ok: boolean; ticket: string; expiresAt: number }>(
      cleanHubUrl,
      `/api/v1/nodes/${encodeURIComponent(nodeId)}/proxy-ticket`,
      {
        method: "POST",
        body: JSON.stringify({ port }),
      },
    );
    if (res?.ticket && typeof res.expiresAt === "number") {
      const entry = { ticket: res.ticket, expiresAt: res.expiresAt };
      proxyTicketCache.set(cacheKey, entry);
      return entry;
    }
  } catch {
    // Caller can gracefully fall back to un-ticketed proxy URL (works if browser already has Hub cookie)
  }
  return null;
}

/**
 * Strips any internal `__nous_proxy_ticket` query parameter for clean display in address bars
 * and navigation history while preserving all other query parameters and hash fragments.
 */
export function stripProxyTicketFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    if (!parsed.searchParams.has(NODE_PROXY_TICKET_QUERY_PARAM)) {
      return rawUrl.trim();
    }
    parsed.searchParams.delete(NODE_PROXY_TICKET_QUERY_PARAM);
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Resolves the authenticated load URL for an embedded WebView / iframe preview.
 * When `rawUrl` targets a Hub remote-node proxy endpoint without a ticket, mints (or reuses
 * cached) short-lived scoped proxy ticket via `POST /api/v1/nodes/:nodeId/proxy-ticket` so
 * cross-origin iframes and standalone Tauri child WebViews authenticate seamlessly without 401.
 */
export async function resolveWebPreviewLoadUrl(
  rawUrl: string,
  hubUrl: string,
  mintFn: typeof mintNodeProxyTicket = mintNodeProxyTicket,
): Promise<string> {
  const meta = parseHubProxyUrlMeta(rawUrl);
  if (!meta || meta.hasTicket || !hubUrl.trim()) {
    return rawUrl;
  }
  const minted = await mintFn(hubUrl, meta.nodeId, meta.port);
  if (!minted?.ticket) {
    return rawUrl;
  }
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.set(NODE_PROXY_TICKET_QUERY_PARAM, minted.ticket);
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export async function openResolvedLinkInSystemBrowser(
  rawUrl: string,
  ctx: ActiveLinkContext,
): Promise<string> {
  const proxyMeta = parseHubProxyUrlMeta(rawUrl);
  if (proxyMeta && ctx.hubUrl && !proxyMeta.hasTicket) {
    const minted = await mintNodeProxyTicket(ctx.hubUrl, proxyMeta.nodeId, proxyMeta.port);
    if (minted?.ticket) {
      const parsed = new URL(rawUrl);
      parsed.searchParams.set(NODE_PROXY_TICKET_QUERY_PARAM, minted.ticket);
      const urlWithTicket = parsed.toString();
      await openExternalUrl(urlWithTicket);
      return urlWithTicket;
    }
    await openExternalUrl(rawUrl);
    return rawUrl;
  }

  const initial = resolveAgentLinkUrl(rawUrl, ctx);
  if (initial.isRemoteProxied && initial.proxyNodeId && initial.proxyPort && ctx.hubUrl) {
    const minted = await mintNodeProxyTicket(ctx.hubUrl, initial.proxyNodeId, initial.proxyPort);
    const finalResolved = resolveAgentLinkUrl(rawUrl, {
      ...ctx,
      proxyTicket: minted?.ticket ?? null,
    });
    await openExternalUrl(finalResolved.targetUrl);
    return finalResolved.targetUrl;
  }

  await openExternalUrl(initial.targetUrl);
  return initial.targetUrl;
}

// ---------- Reactive Stores for MarkdownRenderer & Settings ----------

let activeLinkContextState: ActiveLinkContext = {
  hubUrl: "",
  activeNodeId: null,
  activeNodeName: null,
  isLocalNode: true,
};
const activeContextListeners = new Set<() => void>();

export function setActiveLinkContext(next: ActiveLinkContext): void {
  if (
    activeLinkContextState.hubUrl === next.hubUrl &&
    activeLinkContextState.activeNodeId === next.activeNodeId &&
    activeLinkContextState.activeNodeName === next.activeNodeName &&
    activeLinkContextState.isLocalNode === next.isLocalNode
  ) {
    return;
  }
  activeLinkContextState = next;
  for (const listener of activeContextListeners) {
    listener();
  }
}

export function getActiveLinkContext(): ActiveLinkContext {
  return activeLinkContextState;
}

export function subscribeActiveLinkContext(listener: () => void): () => void {
  activeContextListeners.add(listener);
  return () => {
    activeContextListeners.delete(listener);
  };
}

export function useActiveLinkContext(): ActiveLinkContext {
  return useSyncExternalStore(
    subscribeActiveLinkContext,
    getActiveLinkContext,
    getActiveLinkContext,
  );
}

let cachedPolicySnapshot: LinkOpenPolicy | null = null;
const policyListeners = new Set<() => void>();

function notifyPolicyListeners(): void {
  for (const listener of policyListeners) {
    listener();
  }
}

function getPolicySnapshot(): LinkOpenPolicy {
  if (cachedPolicySnapshot === null) {
    cachedPolicySnapshot = loadLinkOpenPolicy();
  }
  return cachedPolicySnapshot;
}

export function subscribeLinkOpenPolicy(listener: () => void): () => void {
  policyListeners.add(listener);
  const onEvent = () => {
    cachedPolicySnapshot = loadLinkOpenPolicy();
    listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener(LINK_POLICY_CHANGED_EVENT, onEvent);
    window.addEventListener("storage", onEvent);
  }
  return () => {
    policyListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener(LINK_POLICY_CHANGED_EVENT, onEvent);
      window.removeEventListener("storage", onEvent);
    }
  };
}

export function useLinkOpenPolicy(): LinkOpenPolicy {
  return useSyncExternalStore(subscribeLinkOpenPolicy, getPolicySnapshot, () => "system_browser");
}

let cachedSshAliasesSnapshot: Record<string, string> | null = null;
const sshAliasListeners = new Set<() => void>();

function notifySshAliasListeners(): void {
  for (const listener of sshAliasListeners) {
    listener();
  }
}

function getSshAliasesSnapshot(): Record<string, string> {
  if (cachedSshAliasesSnapshot === null) {
    cachedSshAliasesSnapshot = loadNodeSshHostAliases();
  }
  return cachedSshAliasesSnapshot;
}

const EMPTY_ALIASES: Record<string, string> = {};

export function subscribeNodeSshHostAliases(listener: () => void): () => void {
  sshAliasListeners.add(listener);
  const onEvent = () => {
    cachedSshAliasesSnapshot = loadNodeSshHostAliases();
    listener();
  };
  if (typeof window !== "undefined") {
    window.addEventListener(NODE_SSH_ALIASES_CHANGED_EVENT, onEvent);
    window.addEventListener("storage", onEvent);
  }
  return () => {
    sshAliasListeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener(NODE_SSH_ALIASES_CHANGED_EVENT, onEvent);
      window.removeEventListener("storage", onEvent);
    }
  };
}

export function useNodeSshHostAliases(): Record<string, string> {
  return useSyncExternalStore(
    subscribeNodeSshHostAliases,
    getSshAliasesSnapshot,
    () => EMPTY_ALIASES,
  );
}

let cachedDesktopRuntimeInfo: DesktopRuntimeInfo | null | undefined;
let pendingDesktopInfoPromise: Promise<DesktopRuntimeInfo | null> | null = null;

function loadCachedDesktopRuntimeInfo(): Promise<DesktopRuntimeInfo | null> {
  if (cachedDesktopRuntimeInfo !== undefined) {
    return Promise.resolve(cachedDesktopRuntimeInfo);
  }
  if (!isTauriDesktop()) {
    cachedDesktopRuntimeInfo = null;
    return Promise.resolve(null);
  }
  if (!pendingDesktopInfoPromise) {
    pendingDesktopInfoPromise = getDesktopRuntimeInfo()
      .then((info) => {
        cachedDesktopRuntimeInfo = info;
        return info;
      })
      .catch(() => {
        cachedDesktopRuntimeInfo = null;
        return null;
      });
  }
  return pendingDesktopInfoPromise;
}

/**
 * Shared React hook resolving accurate per-session/per-pane cloud-agent `ActiveLinkContext`
 * (`hubUrl`, `activeNodeId`, `activeNodeName`, `isLocalNode`) with cached Tauri runtime metadata.
 * Memoized strictly on primitive values so 10s node heartbeat telemetry (`lastHeartbeat`,
 * `cpuLoadPct`, `memoryUsedMb`) never invalidates the returned object reference.
 */
export function useResolvedLinkContext(
  hubUrl: string,
  node: NodeSummary | null,
  fallbackNodeId?: string | null,
): ActiveLinkContext {
  const globalCtx = useActiveLinkContext();
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(() =>
    cachedDesktopRuntimeInfo ?? null,
  );

  useEffect(() => {
    if (!isTauriDesktop() || cachedDesktopRuntimeInfo !== undefined) return;
    let cancelled = false;
    void loadCachedDesktopRuntimeInfo().then((info) => {
      if (!cancelled) setDesktopInfo(info);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const nodeId = node?.id ?? null;
  const nodeName = node?.name ?? null;
  const nodePlatform = node?.platform ?? null;
  const activeNodeId = nodeId ?? fallbackNodeId ?? null;
  const effectiveNodeName = nodeName ?? activeNodeId;
  const hasDesktopInfo = desktopInfo !== null;
  const desktopPlatform = desktopInfo?.platform ?? null;
  const desktopHostname = desktopInfo?.hostname ?? null;
  const globalHubUrl = globalCtx.hubUrl;
  const globalActiveNodeId = globalCtx.activeNodeId;
  const globalIsLocalNode = globalCtx.isLocalNode;

  const isLocalNode =
    !hasDesktopInfo && globalHubUrl === hubUrl && globalActiveNodeId === activeNodeId
      ? globalIsLocalNode
      : inferIsLocalNode(
          nodeId !== null
            ? { id: nodeId, name: nodeName ?? nodeId, platform: nodePlatform ?? "linux" }
            : null,
          {
            desktopInfo: hasDesktopInfo
              ? { platform: desktopPlatform ?? "", hostname: desktopHostname }
              : null,
            hubUrl,
          },
        );

  return useMemo<ActiveLinkContext>(
    () => ({
      hubUrl,
      activeNodeId,
      activeNodeName: effectiveNodeName,
      isLocalNode,
    }),
    [hubUrl, activeNodeId, effectiveNodeName, isLocalNode],
  );
}
