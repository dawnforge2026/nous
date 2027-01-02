import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Moon,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { SavedHubBookmark } from "../lib/api.js";
import { useImeCompositionGuard } from "../lib/ime.js";
import {
  classifyHubNetwork,
  credentialStoreName,
  isMacOS,
  macDragRegionProps,
} from "../lib/platform.js";
import type { LocalProfileSummary } from "../lib/tauri-bridge.js";
import { NousBrandMark } from "./NousBrandMark.js";
import { WEB_APP_VERSION } from "./UpdateBanner.js";

export interface ConnectHubScreenProps {
  hubUrl: string;
  mode: "auth_required" | "connection_error";
  errorDetail: string | null;
  connecting: boolean;
  theme: "light" | "dark";
  isDesktop: boolean;
  /** True when running inside macOS Overlay titlebar; Windows MUST NEVER attach drag regions. */
  isMacOverlay?: boolean;
  isFirstTimeSetup?: boolean;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  onToggleTheme: () => void;
  onChangeHubUrl: (url: string) => void;
  onSubmitAuth: (
    hubUrl: string,
    token: string,
    opts: { rememberCredential: boolean; label?: string; lanUrl?: string; fallbackUrl?: string },
  ) => Promise<void>;
  onRetryConnection: (
    hubUrl: string,
    opts?: { label?: string; lanUrl?: string; fallbackUrl?: string },
  ) => Promise<void>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onRemoveSavedHub: (idOrUrl: string) => void;
}

function normalizeHubUrlKey(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Translates raw English HTTP/network/401 auth errors into clean Chinese user guidance (PR-C-7).
 */
export function localizeConnectError(
  raw: string | null | undefined,
  mode: "auth_required" | "connection_error",
): string | null {
  const msg = raw?.trim();
  if (!msg) return null;
  if (
    /valid\s+hub\s+api\s+bearer\s+token|bearer\s+token\s+or\s+session\s+cookie\s+required|session\s+cookie\s+required/i.test(
      msg,
    )
  ) {
    return "当前 Hub 已启用 Token 保护，请输入 NOUS_API_TOKEN 或一键使用本机 Profile 登录。";
  }
  if (
    /\b401\b|unauthorized|invalid\s+(?:api\s+)?token|bad\s+credentials|authentication\s+required|auth\s+failed|token\s+expired|missing\s+(?:api\s+)?token/i.test(
      msg,
    )
  ) {
    return "API Token 无效或已失效，请核对 NOUS_API_TOKEN 后重试。";
  }
  if (/\b403\b|forbidden/i.test(msg)) {
    return "访问被拒绝（HTTP 403），请确认当前 API Token 权限配置。";
  }
  if (/failed to fetch|networkerror|load failed|econnrefused|connection refused/i.test(msg)) {
    return mode === "auth_required"
      ? "验证 Token 时无法连接到 Hub 服务，请检查 Hub 是否运行中。"
      : "无法连接到 Hub 服务，请检查 Hub 是否已启动、局域网/隧道连通性或端口是否正确。";
  }
  if (/timeout|timed out|abort/i.test(msg)) {
    return "连接 Hub 超时，请检查网络、代理或防火墙设置后重试。";
  }
  return msg;
}

export function ConnectHubScreen({
  hubUrl,
  mode,
  errorDetail,
  connecting,
  theme,
  isDesktop,
  isMacOverlay,
  isFirstTimeSetup = false,
  localProfiles,
  savedHubs,
  onToggleTheme,
  onChangeHubUrl,
  onSubmitAuth,
  onRetryConnection,
  onConnectLocalProfile,
  onConnectSavedHub,
  onRemoveSavedHub,
}: ConnectHubScreenProps) {
  const effectiveMacOverlay = isMacOverlay ?? (isDesktop && isMacOS());
  const dragProps = macDragRegionProps(effectiveMacOverlay);
  const storeName = credentialStoreName();

  const findBookmarkByUrl = (url: string): SavedHubBookmark | undefined => {
    const key = normalizeHubUrlKey(url);
    if (!key) return undefined;
    return savedHubs.find((bm) => normalizeHubUrlKey(bm.hubUrl) === key);
  };

  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [labelDraft, setLabelDraft] = useState(() => findBookmarkByUrl(hubUrl)?.name ?? "");
  const [lanUrlDraft, setLanUrlDraft] = useState(() => findBookmarkByUrl(hubUrl)?.lanUrl ?? "");
  const [fallbackUrlDraft, setFallbackUrlDraft] = useState(
    () => findBookmarkByUrl(hubUrl)?.fallbackUrl ?? "",
  );
  const [showDualEndpoints, setShowDualEndpoints] = useState(() =>
    Boolean(findBookmarkByUrl(hubUrl)?.lanUrl || findBookmarkByUrl(hubUrl)?.fallbackUrl),
  );
  const [tokenDraft, setTokenDraft] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [rememberCredential, setRememberCredential] = useState(isDesktop);
  const [localError, setLocalError] = useState<string | null>(null);
  const userEditedLabelRef = useRef(false);
  const connectIme = useImeCompositionGuard();

  // Sync urlDraft whenever parent hubUrl changes (P2-10)
  useEffect(() => {
    setUrlDraft(hubUrl);
    userEditedLabelRef.current = false;
  }, [hubUrl]);

  // Auto-fill or clear saved Hub label whenever URL matches/leaves an existing saved bookmark (PR-A-P0-6)
  useEffect(() => {
    if (userEditedLabelRef.current) return;
    const matched = findBookmarkByUrl(urlDraft);
    setLabelDraft(matched ? matched.name : "");
    setLanUrlDraft(matched?.lanUrl ?? "");
    setFallbackUrlDraft(matched?.fallbackUrl ?? "");
    if (matched?.lanUrl || matched?.fallbackUrl) {
      setShowDualEndpoints(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlDraft, savedHubs]);

  const networkKind = classifyHubNetwork(urlDraft);
  const sameHubAsCurrent = normalizeHubUrlKey(urlDraft) === normalizeHubUrlKey(hubUrl);
  const requiresTokenNow = mode === "auth_required" && sameHubAsCurrent && !tokenDraft.trim();
  const displayErrorDetail = useMemo(
    () => localizeConnectError(errorDetail, mode),
    [errorDetail, mode],
  );

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (connecting || connectIme.isRecentlyComposing()) return;
    const cleanUrl = urlDraft.trim().replace(/\/+$/, "");
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
      setLocalError("Hub 地址需以 http:// 或 https:// 开头");
      return;
    }
    if (requiresTokenNow) {
      setLocalError("当前 Hub 需要 API Token，请输入后再连接");
      return;
    }
    const cleanLanUrl = lanUrlDraft.trim().replace(/\/+$/, "");
    if (cleanLanUrl && !cleanLanUrl.startsWith("http://") && !cleanLanUrl.startsWith("https://")) {
      setLocalError("LAN 直连地址需以 http:// 或 https:// 开头");
      return;
    }
    const cleanFallbackUrl = fallbackUrlDraft.trim().replace(/\/+$/, "");
    if (
      cleanFallbackUrl &&
      !cleanFallbackUrl.startsWith("http://") &&
      !cleanFallbackUrl.startsWith("https://")
    ) {
      setLocalError("Relay / 备用地址需以 http:// 或 https:// 开头");
      return;
    }
    setLocalError(null);
    onChangeHubUrl(cleanUrl);
    const label = labelDraft.trim() || undefined;
    const extraEndpoints = {
      ...(cleanLanUrl ? { lanUrl: cleanLanUrl } : {}),
      ...(cleanFallbackUrl ? { fallbackUrl: cleanFallbackUrl } : {}),
    };
    if (tokenDraft.trim()) {
      await onSubmitAuth(cleanUrl, tokenDraft.trim(), {
        rememberCredential,
        label,
        ...extraEndpoints,
      });
    } else {
      await onRetryConnection(cleanUrl, { label, ...extraEndpoints });
    }
  }

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-canvas)",
        overflow: "hidden",
      }}
    >
      {/* In-flow top drag strip (macOS Overlay only; Windows keeps native titlebar with zero page drag regions) */}
      <div
        {...dragProps}
        style={{
          height: effectiveMacOverlay ? 36 : 16,
          flexShrink: 0,
          width: "100%",
        }}
      />
      <div
        {...dragProps}
        style={{
          flex: 1,
          minHeight: 0,
          width: "100%",
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          padding: "8px 20px 24px",
        }}
      >
        <div
          style={{
            width: "min(500px, 100%)",
            margin: "auto",
            flexShrink: 0,
            background: "var(--bg-surface)",
            border: "1px solid var(--border-hairline)",
            borderRadius: "var(--radius-lg)",
            padding: 26,
            boxShadow: "var(--shadow-md)",
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
        {/* Top bar */}
        <div
          {...dragProps}
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <NousBrandMark size={36} title="Nous" />
            <div>
              <h1 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.015em" }}>
                连接到 Nous Hub
              </h1>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                多机智能体统一驾驶舱 · {isDesktop ? "桌面客户端" : "Web 控制台"}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-sm"
            onClick={onToggleTheme}
            title="切换浅色 / 深色主题"
            aria-label="切换浅色 / 深色主题"
          >
            {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
          </button>
        </div>

        {/* Status Diagnostic / First-Time Onboarding Banner (P1-03) */}
        {isFirstTimeSetup && mode === "connection_error" ? (
          <div
            style={{
              padding: "12px 14px",
              borderRadius: "var(--radius-md)",
              background: "var(--accent-soft)",
              color: "var(--text-primary)",
              fontSize: 12,
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
            }}
          >
            <Sparkles size={16} color="var(--accent-primary)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>欢迎使用 Nous 桌面客户端</div>
              <div style={{ color: "var(--text-secondary)", lineHeight: 1.55 }}>
                本机尚未检测到已配置的本地 Profile。请输入你的 Nous Hub 地址（如局域网、Tailscale 或本机地址）与 API Token 即可开始使用。
              </div>
            </div>
          </div>
        ) : mode === "connection_error" ? (
          <div
            style={{
              padding: "11px 13px",
              borderRadius: "var(--radius-md)",
              background: "var(--status-danger-bg)",
              color: "var(--status-danger)",
              fontSize: 12,
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
            }}
          >
            <WifiOff size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>无法连接到 Hub 服务</div>
              <div style={{ opacity: 0.92, wordBreak: "break-word" }}>
                {displayErrorDetail || `无法访问 ${hubUrl}，请检查 Hub 是否已启动、局域网/隧道连通性或地址端口是否正确。`}
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              padding: "11px 13px",
              borderRadius: "var(--radius-md)",
              background: "var(--accent-soft)",
              color: "var(--text-primary)",
              fontSize: 12,
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
            }}
          >
            <KeyRound size={16} color="var(--accent-primary)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>需要 Hub 身份认证</div>
              <div style={{ color: "var(--text-secondary)" }}>
                {displayErrorDetail || "当前 Hub 已启用 Token 保护，请输入 NOUS_API_TOKEN 或一键使用本机 Profile 登录。"}
              </div>
            </div>
          </div>
        )}

        {/* Saved Multi-Hub Bookmarks (P0-04, P1-03) */}
        {savedHubs.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", display: "flex", alignItems: "center", gap: 5 }}>
              <Bookmark size={12} />
              <span>已保存的 Hub 环境</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {savedHubs.map((bm) => (
                <div
                  key={bm.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "8px 10px",
                    borderRadius: "var(--radius-md)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                  }}
                >
                  <button
                    type="button"
                    disabled={connecting}
                    onClick={() => {
                      userEditedLabelRef.current = false;
                      setUrlDraft(bm.hubUrl);
                      setLabelDraft(bm.name);
                      void onConnectSavedHub(bm);
                    }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      textAlign: "left",
                      cursor: connecting ? "wait" : "pointer",
                      color: "var(--text-primary)",
                    }}
                  >
                    <div style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "flex", alignItems: "center", gap: 6 }}>
                      <span>{bm.name}</span>
                      {(bm.lanUrl || bm.fallbackUrl) && (
                        <span className="ui-badge mono" style={{ fontSize: 10 }}>
                          LAN/Relay
                        </span>
                      )}
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {bm.lanUrl && bm.fallbackUrl
                        ? `LAN: ${bm.lanUrl} · Relay: ${bm.fallbackUrl}`
                        : bm.hubUrl}
                    </div>
                  </button>
                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={connecting}
                      onClick={() => {
                        userEditedLabelRef.current = false;
                        setUrlDraft(bm.hubUrl);
                        setLabelDraft(bm.name);
                        void onConnectSavedHub(bm);
                      }}
                    >
                      连接
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                      title="移除书签"
                      aria-label={`移除 ${bm.name}`}
                      onClick={() => onRemoveSavedHub(bm.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Tauri Local Profile One-Click Connect */}
        {localProfiles.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              本机已发现的 Profile
            </div>
            {localProfiles.map((prof) => (
              <button
                key={prof.profile}
                type="button"
                disabled={connecting}
                onClick={() => {
                  userEditedLabelRef.current = false;
                  setUrlDraft(prof.hubUrl);
                  void onConnectLocalProfile(prof);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "9px 11px",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-subtle)",
                  cursor: connecting ? "wait" : "pointer",
                  textAlign: "left",
                  color: "var(--text-primary)",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
                    <Sparkles size={14} color="var(--accent-primary)" />
                    <span>一键连接 {prof.profile} Profile</span>
                    {prof.hasToken && <span className="ui-badge ui-badge-ok">含本机凭证</span>}
                  </div>
                  <div
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: "var(--text-muted)",
                      marginTop: 2,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {prof.hubUrl}
                  </div>
                </div>
                <span className="ui-btn ui-btn-primary ui-btn-xs">连接</span>
              </button>
            ))}
          </div>
        )}

        {/* Manual Hub URL & Token Form */}
        <form onSubmit={(e) => void handleFormSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div>
            <label
              htmlFor="connect-hub-url"
              style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 5 }}
            >
              Hub 服务地址
            </label>
            <input
              id="connect-hub-url"
              className="ui-input mono"
              value={urlDraft}
              {...connectIme.compositionProps}
              onKeyDown={(e) => connectIme.blockPostCompositionFormEnter(e)}
              onChange={(e) => {
                userEditedLabelRef.current = false;
                setUrlDraft(e.target.value);
              }}
              placeholder="http://127.0.0.1:8787"
              autoComplete="off"
            />
            {networkKind === "private_lan" && (
              <div
                style={{
                  marginTop: 5,
                  fontSize: 11,
                  color: "var(--text-muted)",
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 6,
                }}
              >
                <Wifi size={13} style={{ flexShrink: 0, marginTop: 2, color: "var(--accent-teal)" }} />
                <span>检测到局域网 / Tailscale 私有地址，可直接安全连通。</span>
              </div>
            )}
            {networkKind === "public_http" && (
              <div
                style={{
                  marginTop: 5,
                  fontSize: 11,
                  color: "var(--status-warn)",
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 6,
                }}
              >
                <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>公网明文 HTTP 连接存在凭证泄露风险，跨公网建议使用 HTTPS 反代或 Tailscale。</span>
              </div>
            )}
            {networkKind === "https" && (
              <div
                style={{
                  marginTop: 5,
                  fontSize: 11,
                  color: "var(--status-ok)",
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 6,
                }}
              >
                <Globe size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>已启用 HTTPS 加密传输。</span>
              </div>
            )}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <div style={{ gridColumn: "1 / -1" }}>
              <label
                htmlFor="connect-hub-token"
                style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 5 }}
              >
                API Token（<code className="mono" style={{ fontSize: 11 }}>NOUS_API_TOKEN</code>
                {mode === "auth_required" ? "，必填" : "，可选"}）
              </label>
              <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <input
                  id="connect-hub-token"
                  type={showToken ? "text" : "password"}
                  className="ui-input mono"
                  style={{ paddingRight: 36 }}
                  value={tokenDraft}
                  {...connectIme.compositionProps}
                  onKeyDown={(e) => connectIme.blockPostCompositionFormEnter(e)}
                  onChange={(e) => setTokenDraft(e.target.value)}
                  placeholder="粘贴 credentials.env 中的 NOUS_API_TOKEN..."
                  autoComplete="off"
                />
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => setShowToken((v) => !v)}
                  aria-label={showToken ? "隐藏 API Token" : "显示 API Token"}
                  title={showToken ? "隐藏 API Token" : "显示 API Token"}
                  style={{
                    position: "absolute",
                    right: 5,
                    width: 26,
                    height: 26,
                    padding: 0,
                  }}
                >
                  {showToken ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>

            <div style={{ gridColumn: "1 / -1" }}>
              <label
                htmlFor="connect-hub-label"
                style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 5 }}
              >
                环境备注名称（可选，便于多 Hub 一键切换）
              </label>
              <input
                id="connect-hub-label"
                className="ui-input"
                value={labelDraft}
                {...connectIme.compositionProps}
                onKeyDown={(e) => connectIme.blockPostCompositionFormEnter(e)}
                onChange={(e) => {
                  userEditedLabelRef.current = true;
                  setLabelDraft(e.target.value);
                }}
                placeholder="例如：研发机 Hub / 家庭主机"
                autoComplete="off"
              />
            </div>

            <div style={{ gridColumn: "1 / -1" }}>
              <button
                type="button"
                data-testid="toggle-dual-endpoint-fields"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ padding: "2px 4px", fontSize: 11.5, color: "var(--text-secondary)" }}
                onClick={() => setShowDualEndpoints((v) => !v)}
              >
                {showDualEndpoints
                  ? "收起双地址配置（LAN 直连 / Relay 备用）"
                  : "可选：配置 LAN 直连优先 & Relay 备用地址"}
              </button>
              {showDualEndpoints && (
                <div
                  style={{
                    marginTop: 8,
                    padding: 10,
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div>
                    <label
                      htmlFor="connect-hub-lan-url"
                      style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 4 }}
                    >
                      LAN Direct URL（局域网直连优先）
                    </label>
                    <input
                      id="connect-hub-lan-url"
                      data-testid="connect-hub-lan-url"
                      className="ui-input mono"
                      value={lanUrlDraft}
                      {...connectIme.compositionProps}
                      onKeyDown={(e) => connectIme.blockPostCompositionFormEnter(e)}
                      onChange={(e) => setLanUrlDraft(e.target.value)}
                      placeholder="http://192.168.1.50:8787"
                      autoComplete="off"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="connect-hub-fallback-url"
                      style={{ display: "block", fontSize: 11.5, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 4 }}
                    >
                      Relay / Fallback URL（离开局域网自动切换）
                    </label>
                    <input
                      id="connect-hub-fallback-url"
                      data-testid="connect-hub-fallback-url"
                      className="ui-input mono"
                      value={fallbackUrlDraft}
                      {...connectIme.compositionProps}
                      onKeyDown={(e) => connectIme.blockPostCompositionFormEnter(e)}
                      onChange={(e) => setFallbackUrlDraft(e.target.value)}
                      placeholder="http://127.0.0.1:18787 或 https://relay.example.com"
                      autoComplete="off"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {isDesktop && (
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                checked={rememberCredential}
                onChange={(e) => setRememberCredential(e.target.checked)}
                style={{ accentColor: "var(--accent-primary)" }}
              />
              <span>在此设备安全记住凭据（写入 {storeName}，重启免重输）</span>
            </label>
          )}

          {localError && (
            <div style={{ fontSize: 12, color: "var(--status-danger)" }}>{localError}</div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
            <button
              id="connect-hub-submit"
              type="submit"
              className="ui-btn ui-btn-primary"
              style={{ flex: 1, height: 36 }}
              disabled={connecting || requiresTokenNow}
            >
              {connecting ? <RefreshCw size={14} className="animate-spin" /> : <Server size={14} />}
              <span>{tokenDraft.trim() ? "登录并连接 Hub" : "测试并连接 Hub"}</span>
            </button>
          </div>
        </form>

        <div
          style={{
            paddingTop: 10,
            borderTop: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: 11,
            color: "var(--text-muted)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <ShieldCheck size={13} color="var(--status-ok)" />
            {isDesktop
              ? `凭据由 ${storeName} 加密隔离存储`
              : "地址自动记忆，凭据仅通过 HttpOnly 会话 Cookie 鉴权"}
          </span>
          <span className="mono">v{WEB_APP_VERSION}</span>
        </div>
        </div>
      </div>
    </div>
  );
}
