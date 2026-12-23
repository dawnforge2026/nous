import { useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Download,
  LogOut,
  Moon,
  Server,
  Shield,
  Sun,
} from "lucide-react";
import { isInsecureRemoteHttp } from "../lib/api.js";
import type { LocalProfileSummary } from "../lib/tauri-bridge.js";
import { BotKnowledgeEditor } from "../components/BotKnowledgeEditor.js";
import { WEB_APP_VERSION } from "../components/UpdateBanner.js";

interface SettingsViewProps {
  hubUrl: string;
  activeProfile: string;
  theme: "light" | "dark";
  isDesktop: boolean;
  localProfiles: LocalProfileSummary[];
  onChangeTheme: (theme: "light" | "dark") => void;
  onUpdateHubUrl: (url: string) => void;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
}

export function SettingsView({
  hubUrl,
  activeProfile,
  theme,
  isDesktop,
  localProfiles,
  onChangeTheme,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onDisconnect,
  onCheckUpdates,
}: SettingsViewProps) {
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const insecureHttp = isInsecureRemoteHttp(hubUrl);

  function handleSaveUrl(e: React.FormEvent) {
    e.preventDefault();
    const clean = urlDraft.trim().replace(/\/$/, "");
    if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
      toast.error("Hub 地址必须以 http:// 或 https:// 开头");
      return;
    }
    onUpdateHubUrl(clean);
    toast.success("已更新并持久化 Hub 连接地址");
  }

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 24 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 20, fontWeight: 650 }}>系统设置与全局规则</h1>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
            管理 Hub 连接、外观主题、客户端更新，以及面向全体 Bot 生效的全局{" "}
            <code className="mono" style={{ fontSize: 12 }}>INVARIANTS.md</code>。
          </p>
        </div>

        {/* Connection & Profile */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 18,
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 14,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
              <Server size={16} color="var(--accent-primary)" />
              <span>Hub 连接配置</span>
              <span className="ui-badge mono">{activeProfile}</span>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="ui-btn ui-btn-xs" onClick={onCheckUpdates}>
                <Download size={12} />
                <span>检查更新 (v{WEB_APP_VERSION})</span>
              </button>
              <button type="button" className="ui-btn ui-btn-danger ui-btn-xs" onClick={() => void onDisconnect()}>
                <LogOut size={12} />
                <span>断开 / 重新登录</span>
              </button>
            </div>
          </div>

          <form onSubmit={handleSaveUrl} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="ui-input mono"
              style={{ flex: 1, minWidth: 240 }}
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
            />
            <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm">
              保存并重连
            </button>
          </form>

          {insecureHttp && (
            <div
              style={{
                fontSize: 12,
                color: "var(--status-warn)",
                display: "flex",
                alignItems: "center",
                gap: 6,
              }}
            >
              <AlertTriangle size={14} />
              <span>当前使用明文 HTTP 连接远端 Hub；局域网/Tailscale 内网正常可用，跨公网建议启用 HTTPS 反代。</span>
            </div>
          )}

          {isDesktop && localProfiles.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>切换本机 Profile：</span>
              {localProfiles.map((p) => (
                <button
                  key={p.profile}
                  type="button"
                  className={`ui-btn ui-btn-xs ${p.profile === activeProfile ? "ui-btn-primary" : ""}`}
                  onClick={() => void onConnectLocalProfile(p)}
                >
                  {p.profile} ({p.hubUrl})
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Appearance */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 18,
            background: "var(--bg-surface)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div>
            <div style={{ fontWeight: 650, fontSize: 14 }}>界面外观主题</div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
              默认清爽浅色主题，支持随时切换低噪高质感深色主题。
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className={`ui-btn ui-btn-sm ${theme === "light" ? "ui-btn-primary" : ""}`}
              onClick={() => onChangeTheme("light")}
            >
              <Sun size={14} />
              <span>浅色 (默认)</span>
            </button>
            <button
              type="button"
              className={`ui-btn ui-btn-sm ${theme === "dark" ? "ui-btn-primary" : ""}`}
              onClick={() => onChangeTheme("dark")}
            >
              <Moon size={14} />
              <span>深色</span>
            </button>
          </div>
        </section>

        {/* Global INVARIANTS.md Editor (with explicit double-confirmation guard) */}
        <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Shield size={16} color="var(--status-warn)" />
            <strong style={{ fontSize: 15 }}>
              全局硬约束与共享技能（<code className="mono" style={{ fontSize: 13 }}>global/INVARIANTS.md</code>）
            </strong>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
            此区域的规则会注入所有 Bot 的系统提示词，保存前需显式勾选二次确认，并通过 Secret Guard 与硬容量校验后自动提交 Git。
          </div>
          <div style={{ height: 480 }}>
            <BotKnowledgeEditor hubUrl={hubUrl} botId={null} theme={theme} />
          </div>
        </section>
      </div>
    </div>
  );
}
