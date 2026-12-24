import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Bookmark,
  Download,
  LogOut,
  Monitor,
  Moon,
  Plus,
  Power,
  Server,
  Shield,
  Sun,
  Trash2,
  Wifi,
} from "lucide-react";
import {
  deriveHubDisplayName,
  type ResolvedTheme,
  type SavedHubBookmark,
  type ThemePreference,
} from "../lib/api.js";
import { classifyHubNetwork } from "../lib/platform.js";
import {
  getAutostartEnabled,
  setAutostartEnabled,
  type LocalProfileSummary,
} from "../lib/tauri-bridge.js";
import { BotKnowledgeEditor } from "../components/BotKnowledgeEditor.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { WEB_APP_VERSION } from "../components/UpdateBanner.js";

export interface SettingsViewProps {
  hubUrl: string;
  activeProfile: string;
  themePreference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  isDesktop: boolean;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  onChangeThemePreference: (pref: ThemePreference) => void;
  onUpdateHubUrl: (url: string) => void;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onSaveHubBookmark: (name: string, hubUrl: string) => void;
  onRemoveHubBookmark: (idOrUrl: string) => void;
  onDisconnect: () => Promise<void>;
  onCheckUpdates: () => void;
  onKnowledgeDirtyChange?: (dirty: boolean) => void;
}

export function SettingsView({
  hubUrl,
  activeProfile,
  themePreference,
  resolvedTheme,
  isDesktop,
  localProfiles,
  savedHubs,
  onChangeThemePreference,
  onUpdateHubUrl,
  onConnectLocalProfile,
  onConnectSavedHub,
  onSaveHubBookmark,
  onRemoveHubBookmark,
  onDisconnect,
  onCheckUpdates,
  onKnowledgeDirtyChange,
}: SettingsViewProps) {
  const confirm = useConfirm();
  const [urlDraft, setUrlDraft] = useState(hubUrl);
  const [bookmarkNameDraft, setBookmarkNameDraft] = useState("");
  const [bookmarkUrlDraft, setBookmarkUrlDraft] = useState("");
  const [addingBookmark, setAddingBookmark] = useState(false);

  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [autostartBusy, setAutostartBusy] = useState(false);

  useEffect(() => {
    setUrlDraft(hubUrl);
  }, [hubUrl]);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void getAutostartEnabled()
      .then((enabled) => {
        if (!cancelled) setAutostart(enabled);
      })
      .catch(() => {
        if (!cancelled) setAutostart(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isDesktop]);

  const networkKind = classifyHubNetwork(hubUrl);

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

  function handleAddBookmark(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = bookmarkUrlDraft.trim().replace(/\/$/, "");
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
      toast.error("请输入以 http:// 或 https:// 开头的 Hub 地址");
      return;
    }
    const label = bookmarkNameDraft.trim() || deriveHubDisplayName(cleanUrl);
    onSaveHubBookmark(label, cleanUrl);
    setBookmarkNameDraft("");
    setBookmarkUrlDraft("");
    setAddingBookmark(false);
    toast.success(`已保存 Hub 书签 "${label}"`);
  }

  async function handleRemoveBookmark(bm: SavedHubBookmark) {
    const ok = await confirm({
      title: `移除 Hub 书签「${bm.name}」？`,
      description: "将从快捷切换列表中移除该环境记录（不会影响远端 Hub 数据）。",
      detail: bm.hubUrl,
      confirmLabel: "确认移除",
      variant: "danger",
    });
    if (!ok) return;
    onRemoveHubBookmark(bm.id);
    toast.success(`已移除书签 "${bm.name}"`);
  }

  async function handleToggleAutostart() {
    if (autostart === null) return;
    setAutostartBusy(true);
    try {
      const next = !autostart;
      const res = await setAutostartEnabled(next);
      if (res.ok && res.enabled === next) {
        setAutostart(res.enabled);
        toast.success(next ? "已开启开机自启动" : "已关闭开机自启动");
      } else {
        if (res.ok) {
          setAutostart(res.enabled);
        }
        toast.error(res.error || "无法更改开机自启设置，请检查系统权限");
      }
    } finally {
      setAutostartBusy(false);
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto", padding: "24px 28px" }}>
      <div style={{ maxWidth: 920, margin: "0 auto", display: "flex", flexDirection: "column", gap: 22 }}>
        <div data-tauri-drag-region="">
          <h1 data-tauri-drag-region="" style={{ margin: 0, fontSize: 20, fontWeight: 650, letterSpacing: "-0.02em" }}>
            系统设置与全局规则
          </h1>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--text-muted)" }}>
            管理 Hub 连接与多环境书签、外观主题、客户端更新，以及面向全体 Bot 生效的全局{" "}
            <code className="mono" style={{ fontSize: 12 }}>INVARIANTS.md</code>。
          </p>
        </div>

        {/* Connection & Multi-Hub Manager */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 18,
            background: "var(--bg-surface)",
            boxShadow: "var(--shadow-xs)",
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
              {networkKind === "private_lan" && (
                <span className="ui-badge" title="RFC1918 局域网 / Tailscale 私有网络直连">
                  <Wifi size={11} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                </span>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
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

          {networkKind === "public_http" && (
            <div
              style={{
                fontSize: 12,
                color: "var(--status-warn)",
                display: "flex",
                alignItems: "flex-start",
                gap: 6,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>当前使用公网明文 HTTP 连接远端 Hub，建议启用 HTTPS 反向代理或通过 Tailscale 隧道访问。</span>
            </div>
          )}

          {/* Local Profiles */}
          {isDesktop && localProfiles.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>切换本机 Profile：</span>
              {localProfiles.map((p) => {
                const isActive = p.profile === activeProfile && p.hubUrl === hubUrl;
                return (
                  <button
                    key={p.profile}
                    type="button"
                    className={`ui-btn ui-btn-xs ${isActive ? "ui-btn-primary" : ""}`}
                    onClick={() => void onConnectLocalProfile(p)}
                  >
                    {p.profile} ({p.hubUrl})
                  </button>
                );
              })}
            </div>
          )}

          {/* Multi-Hub Bookmarks (P1-03) */}
          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                <Bookmark size={13} />
                <span>多 Hub 环境书签 ({savedHubs.length})</span>
              </div>
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                onClick={() => {
                  setBookmarkUrlDraft(hubUrl);
                  setBookmarkNameDraft(deriveHubDisplayName(hubUrl));
                  setAddingBookmark((v) => !v);
                }}
              >
                <Plus size={12} />
                <span>{addingBookmark ? "收起" : "新增书签"}</span>
              </button>
            </div>

            {addingBookmark && (
              <form
                onSubmit={handleAddBookmark}
                style={{
                  display: "grid",
                  gridTemplateColumns: "minmax(140px, 1fr) minmax(200px, 1.5fr) auto",
                  gap: 8,
                  alignItems: "center",
                }}
              >
                <input
                  className="ui-input"
                  placeholder="环境名称（如 研发机 Hub）"
                  value={bookmarkNameDraft}
                  onChange={(e) => setBookmarkNameDraft(e.target.value)}
                />
                <input
                  className="ui-input mono"
                  placeholder="http://127.0.0.1:8787"
                  value={bookmarkUrlDraft}
                  onChange={(e) => setBookmarkUrlDraft(e.target.value)}
                />
                <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm">
                  保存
                </button>
              </form>
            )}

            {savedHubs.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {savedHubs.map((bm) => {
                  const isCurrent = bm.hubUrl === hubUrl;
                  return (
                    <div
                      key={bm.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "8px 10px",
                        borderRadius: 9,
                        background: isCurrent ? "var(--bg-active)" : "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}>
                          <span>{bm.name}</span>
                          {isCurrent && <span className="ui-badge ui-badge-ok">当前连接</span>}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {bm.hubUrl}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {!isCurrent && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            onClick={() => void onConnectSavedHub(bm)}
                          >
                            切换
                          </button>
                        )}
                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          aria-label={`删除书签 ${bm.name}`}
                          onClick={() => void handleRemoveBookmark(bm)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Appearance & Desktop Preferences */}
        <section
          style={{
            border: "1px solid var(--border-hairline)",
            borderRadius: 12,
            padding: 18,
            background: "var(--bg-surface)",
            boxShadow: "var(--shadow-xs)",
            display: "flex",
            flexDirection: "column",
            gap: 16,
          }}
        >
          <div
            style={{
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
                支持浅色、深色或自动跟随操作系统外观（当前生效：{resolvedTheme === "dark" ? "深色" : "浅色"}）。
              </div>
            </div>
            {/* Segmented Control instead of misused Primary CTAs (P1-16) */}
            <div className="nous-segmented" role="radiogroup" aria-label="界面外观主题">
              <button
                type="button"
                role="radio"
                aria-checked={themePreference === "light"}
                className="nous-segmented-item"
                data-active={themePreference === "light"}
                onClick={() => onChangeThemePreference("light")}
              >
                <Sun size={13} />
                <span>浅色</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={themePreference === "dark"}
                className="nous-segmented-item"
                data-active={themePreference === "dark"}
                onClick={() => onChangeThemePreference("dark")}
              >
                <Moon size={13} />
                <span>深色</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={themePreference === "system"}
                className="nous-segmented-item"
                data-active={themePreference === "system"}
                onClick={() => onChangeThemePreference("system")}
              >
                <Monitor size={13} />
                <span>跟随系统</span>
              </button>
            </div>
          </div>

          {isDesktop && (
            <div
              style={{
                borderTop: "1px solid var(--border-hairline)",
                paddingTop: 14,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <div>
                <div style={{ fontWeight: 650, fontSize: 14, display: "flex", alignItems: "center", gap: 7 }}>
                  <Power size={15} color="var(--accent-primary)" />
                  <span>开机自动启动 Nous 桌面端</span>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                  登录操作系统后在后台静默就绪，随时接收 L2 审批通知与快速唤出。
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={Boolean(autostart)}
                className={`ui-btn ui-btn-sm ${autostart ? "ui-btn-primary" : ""}`}
                disabled={autostart === null || autostartBusy}
                onClick={() => void handleToggleAutostart()}
              >
                {autostart === null ? "检测中..." : autostart ? "已开启" : "已关闭"}
              </button>
            </div>
          )}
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
            <BotKnowledgeEditor
              hubUrl={hubUrl}
              botId={null}
              theme={resolvedTheme}
              onDirtyChange={onKnowledgeDirtyChange}
            />
          </div>
        </section>
      </div>
    </div>
  );
}
