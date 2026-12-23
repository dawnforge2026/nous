import { useState } from "react";
import {
  AlertTriangle,
  KeyRound,
  Moon,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Sun,
  WifiOff,
} from "lucide-react";
import { isInsecureRemoteHttp } from "../lib/api.js";
import type { LocalProfileSummary } from "../lib/tauri-bridge.js";

interface ConnectHubScreenProps {
  hubUrl: string;
  mode: "auth_required" | "connection_error";
  errorDetail: string | null;
  connecting: boolean;
  theme: "light" | "dark";
  isDesktop: boolean;
  localProfiles: LocalProfileSummary[];
  onToggleTheme: () => void;
  onChangeHubUrl: (url: string) => void;
  onSubmitAuth: (hubUrl: string, token: string) => Promise<void>;
  onRetryConnection: (hubUrl: string) => Promise<void>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
}

export function ConnectHubScreen({
  hubUrl,
  mode,
  errorDetail,
  connecting,
  theme,
  isDesktop,
  localProfiles,
  onToggleTheme,
  onChangeHubUrl,
  onSubmitAuth,
  onRetryConnection,
  onConnectLocalProfile,
}: ConnectHubScreenProps) {
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [tokenDraft, setTokenDraft] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  const insecureHttp = isInsecureRemoteHttp(urlDraft);

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = urlDraft.trim().replace(/\/$/, "");
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
      setLocalError("Hub 地址需以 http:// 或 https:// 开头");
      return;
    }
    setLocalError(null);
    onChangeHubUrl(cleanUrl);
    if (tokenDraft.trim()) {
      await onSubmitAuth(cleanUrl, tokenDraft.trim());
    } else {
      await onRetryConnection(cleanUrl);
    }
  }

  return (
    <div
      style={{
        height: "100%",
        width: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--bg-sidebar)",
        padding: 20,
        overflowY: "auto",
      }}
    >
      <div
        style={{
          width: "min(480px, 100%)",
          background: "var(--bg-surface)",
          border: "1px solid var(--border-hairline)",
          borderRadius: 16,
          padding: 28,
          boxShadow: "var(--shadow-md)",
          display: "flex",
          flexDirection: "column",
          gap: 18,
        }}
      >
        {/* Top bar */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                background: "var(--accent-primary)",
                color: "#fff",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                fontSize: 16,
              }}
            >
              N
            </div>
            <div>
              <h1 style={{ margin: 0, fontSize: 17, fontWeight: 650, letterSpacing: "-0.015em" }}>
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
          >
            {theme === "light" ? <Moon size={15} /> : <Sun size={15} />}
          </button>
        </div>

        {/* Status Diagnostic Banner */}
        {mode === "connection_error" ? (
          <div
            style={{
              padding: "11px 13px",
              borderRadius: 10,
              background: "var(--status-danger-bg)",
              color: "var(--status-danger)",
              fontSize: 12.5,
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
            }}
          >
            <WifiOff size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>无法连接到 Hub 服务</div>
              <div style={{ opacity: 0.92, wordBreak: "break-word" }}>
                {errorDetail || `无法访问 ${hubUrl}，请检查 Hub 是否已启动、局域网/隧道连通性或地址端口是否正确。`}
              </div>
            </div>
          </div>
        ) : (
          <div
            style={{
              padding: "11px 13px",
              borderRadius: 10,
              background: "var(--accent-soft)",
              color: "var(--text-primary)",
              fontSize: 12.5,
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
            }}
          >
            <KeyRound size={16} color="var(--accent-primary)" style={{ flexShrink: 0, marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>需要 Hub 身份认证</div>
              <div style={{ color: "var(--text-secondary)" }}>
                {errorDetail || "当前 Hub 已启用 Token 保护，请输入 NOUS_API_TOKEN 或一键使用本机 Profile 登录。"}
              </div>
            </div>
          </div>
        )}

        {/* Tauri Local Profile One-Click Connect */}
        {localProfiles.length > 0 && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
              本机已发现的 Profile
            </div>
            {localProfiles.map((prof) => (
              <button
                key={prof.profile}
                type="button"
                disabled={connecting}
                onClick={() => {
                  setUrlDraft(prof.hubUrl);
                  void onConnectLocalProfile(prof);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  padding: "10px 12px",
                  borderRadius: 10,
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
                      fontSize: 11.5,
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
            <div style={{ position: "relative" }}>
              <input
                id="connect-hub-url"
                className="ui-input mono"
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                placeholder="http://127.0.0.1:8787"
                autoComplete="off"
              />
            </div>
            {insecureHttp && (
              <div
                style={{
                  marginTop: 5,
                  fontSize: 11.5,
                  color: "var(--status-warn)",
                  display: "flex",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <AlertTriangle size={12} />
                <span>明文 HTTP 远端连接：局域网/Tailscale 内网正常可用，跨公网建议使用 HTTPS 反代。</span>
              </div>
            )}
          </div>

          <div>
            <label
              htmlFor="connect-hub-token"
              style={{ display: "block", fontSize: 12, fontWeight: 600, color: "var(--text-secondary)", marginBottom: 5 }}
            >
              API Token（<code className="mono" style={{ fontSize: 11.5 }}>NOUS_API_TOKEN</code>
              {mode === "auth_required" ? "，必填" : "，可选"}）
            </label>
            <input
              id="connect-hub-token"
              type="password"
              className="ui-input mono"
              value={tokenDraft}
              onChange={(e) => setTokenDraft(e.target.value)}
              placeholder="粘贴 credentials.env 中的 NOUS_API_TOKEN..."
              autoComplete="off"
            />
          </div>

          {localError && (
            <div style={{ fontSize: 12, color: "var(--status-danger)" }}>{localError}</div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
            <button
              id="connect-hub-submit"
              type="submit"
              className="ui-btn ui-btn-primary"
              style={{ flex: 1, height: 36 }}
              disabled={connecting}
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
            fontSize: 11.5,
            color: "var(--text-muted)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <ShieldCheck size={13} color="var(--status-ok)" />
            地址自动记忆，凭证仅用于当前会话鉴权
          </span>
          <span className="mono">v0.6.0</span>
        </div>
      </div>
    </div>
  );
}
