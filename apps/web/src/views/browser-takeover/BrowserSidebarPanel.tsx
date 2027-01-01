import { useState } from "react";
import { toast } from "sonner";
import {
  Bot,
  Check,
  Hand,
  Loader2,
  MonitorPlay,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  formatNodeDisplay,
  formatRelativeTime,
  hubFetch,
  upsertNodeBrowserProfileMeta,
  type BotSummary,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserTakeoverRecord,
  type NodeSummary,
} from "../../lib/api.js";
import {
  getBrowserLaunchModeMeta,
  getTakeoverStatusMeta,
  normalizeBrowserNavigateUrl,
} from "../../lib/browser-takeover-ux.js";
import {
  getProfileSsoStatusBadge,
  isSafeHttpUrl,
  unwrapSsoHealthResult,
} from "./helpers.js";

export interface BrowserSidebarPanelProps {
  hubUrl: string;
  nodeId: string;
  nodeOnline: boolean;
  browserCapable: boolean;
  connecting: boolean;
  railOpen: boolean;
  onCloseRail: () => void;
  openTakeovers: BrowserTakeoverRecord[];
  activeTakeoverId: string | null;
  botById: Map<string, BotSummary>;
  nodeById: Map<string, NodeSummary>;
  onRefreshTakeovers: () => Promise<void>;
  onActivateTakeover: (target: {
    takeoverId: string;
    nodeId: string;
    profileId: string;
    leaseId?: string | null;
    tabLabel?: string | null;
    hintUrl?: string | null;
    status?: BrowserTakeoverRecord["status"];
  }) => Promise<void>;
  profiles: BrowserProfileSummary[];
  profilesLoading: boolean;
  profileId: string;
  currentUrl: string;
  urlInput: string;
  onRefreshProfiles: (targetNodeId: string) => Promise<void>;
  onOpenProfile: (
    targetProfileId: string,
    opts?: { initialUrl?: string; attachExistingOnly?: boolean },
  ) => Promise<void>;
  onSsoHealth: (health: BrowserSsoHealth | null) => void;
  onStatusMsg: (msg: string | null) => void;
}

export function BrowserSidebarPanel({
  hubUrl,
  nodeId,
  nodeOnline,
  browserCapable,
  connecting,
  railOpen,
  onCloseRail,
  openTakeovers,
  activeTakeoverId,
  botById,
  nodeById,
  onRefreshTakeovers,
  onActivateTakeover,
  profiles,
  profilesLoading,
  profileId,
  currentUrl,
  urlInput,
  onRefreshProfiles,
  onOpenProfile,
  onSsoHealth,
  onStatusMsg,
}: BrowserSidebarPanelProps) {
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null);
  const [showCreateProfile, setShowCreateProfile] = useState(false);
  const [newProfileId, setNewProfileId] = useState("");
  const [newCheckUrl, setNewCheckUrl] = useState("");
  const [newInitialUrl, setNewInitialUrl] = useState("");
  const [creatingProfile, setCreatingProfile] = useState(false);

  async function handleSsoProbeProfile(targetProfile: BrowserProfileSummary) {
    if (!nodeId || !nodeOnline || !browserCapable) return;
    const candidateCheckUrl =
      targetProfile.meta?.checkUrl ||
      (targetProfile.profileId === profileId.trim() && isSafeHttpUrl(currentUrl)
        ? currentUrl
        : isSafeHttpUrl(urlInput)
          ? urlInput
          : null);
    if (!candidateCheckUrl) {
      toast.warning(
        `档案「${targetProfile.profileId}」未设置检查网址，请先打开页面或在新建/编辑中配置检查网址`,
      );
      return;
    }

    setProbingProfileId(targetProfile.profileId);
    onStatusMsg(null);
    try {
      const raw = await hubFetch<unknown>(
        hubUrl,
        `/api/v1/nodes/${encodeURIComponent(nodeId)}/browser/sso-probe`,
        {
          method: "POST",
          body: JSON.stringify({
            profileId: targetProfile.profileId,
            checkUrl: candidateCheckUrl,
            loginUrlPattern: targetProfile.meta?.loginUrlPattern || "login",
          }),
        },
      );
      const health = unwrapSsoHealthResult(raw);
      if (health) {
        onSsoHealth(health);
        toast[health.status === "healthy" ? "success" : "warning"](
          `档案「${targetProfile.profileId}」登录态：${health.status === "healthy" ? "正常有效" : health.status === "expired" ? "已过期，需重新登录" : "检查异常"}`,
        );
      }
      void onRefreshProfiles(nodeId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "登录态检查失败");
    } finally {
      setProbingProfileId(null);
    }
  }

  async function handleCreateProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!nodeId || !nodeOnline || !browserCapable || creatingProfile) return;
    const cleanId = newProfileId.trim();
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(cleanId)) {
      toast.error("档案名称仅支持字母、数字、点、下划线和连字符（1~64 位）");
      return;
    }

    let normalizedCheckUrl: string | undefined;
    if (newCheckUrl.trim()) {
      const checkRes = normalizeBrowserNavigateUrl(newCheckUrl);
      if (!checkRes.ok) {
        toast.error(`检查网址无效：${checkRes.error}`);
        return;
      }
      normalizedCheckUrl = checkRes.url;
    }

    let normalizedInitialUrl: string | undefined;
    if (newInitialUrl.trim()) {
      const initRes = normalizeBrowserNavigateUrl(newInitialUrl);
      if (!initRes.ok) {
        toast.error(`初始网址无效：${initRes.error}`);
        return;
      }
      normalizedInitialUrl = initRes.url;
    }

    setCreatingProfile(true);
    try {
      await upsertNodeBrowserProfileMeta(hubUrl, nodeId, cleanId, {
        ...(normalizedCheckUrl ? { checkUrl: normalizedCheckUrl } : {}),
      });
      toast.success(`已创建登录态档案「${cleanId}」`);
      setShowCreateProfile(false);
      setNewProfileId("");
      setNewCheckUrl("");
      setNewInitialUrl("");
      await onRefreshProfiles(nodeId);
      if (normalizedInitialUrl || normalizedCheckUrl) {
        await onOpenProfile(cleanId, {
          initialUrl: normalizedInitialUrl ?? normalizedCheckUrl,
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建登录态档案失败");
    } finally {
      setCreatingProfile(false);
    }
  }

  return (
    <>
      <div
        className="browser-rail-backdrop"
        data-open={railOpen}
        onClick={onCloseRail}
      />

      <aside className="browser-rail" data-open={railOpen} aria-label="待接管与登录态档案">
        {/* Section 1: Pending Human Takeovers */}
        <section className="browser-rail-section" data-testid="browser-rail-takeovers">
          <div className="browser-rail-heading">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Hand size={12} color={openTakeovers.length > 0 ? "var(--status-warn)" : undefined} />
              <span>待你接管 ({openTakeovers.length})</span>
            </span>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={() => void onRefreshTakeovers()}
              title="刷新待接管列表"
            >
              <RefreshCw size={11} />
            </button>
          </div>

          {openTakeovers.length === 0 ? (
            <div
              style={{
                fontSize: 11.5,
                color: "var(--text-muted)",
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-surface)",
                border: "1px dashed var(--border-hairline)",
              }}
            >
              暂无待接管的 Bot 浏览器请求
            </div>
          ) : (
            openTakeovers.map((tk) => {
              const meta = getTakeoverStatusMeta(tk.status);
              const tkBot =
                tk.botName ||
                (tk.botId ? botById.get(tk.botId)?.name : undefined) ||
                tk.botId ||
                "Bot";
              const tkNode = nodeById.get(tk.nodeId);
              const tkNodeLabel = tk.nodeName || (tkNode ? formatNodeDisplay(tkNode) : tk.nodeId);
              const isActive = activeTakeoverId === tk.id;

              return (
                <button
                  key={tk.id}
                  type="button"
                  className="browser-takeover-card"
                  data-urgent={tk.status === "waiting_human"}
                  data-active={isActive}
                  onClick={() =>
                    void onActivateTakeover({
                      takeoverId: tk.id,
                      nodeId: tk.nodeId,
                      profileId: tk.profileId,
                      leaseId: tk.leaseId,
                      tabLabel: tk.tabLabel,
                      hintUrl: tk.hintUrl,
                      status: tk.status,
                    })
                  }
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 4,
                        fontSize: 12,
                        fontWeight: 600,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <Bot size={12} style={{ flexShrink: 0 }} />
                      <span>{tkBot}</span>
                    </span>
                    <span className={`ui-badge ${meta.badgeClass}`.trim()}>{meta.label}</span>
                  </div>
                  <div
                    style={{
                      fontSize: 12,
                      color: "var(--text-secondary)",
                      display: "-webkit-box",
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: "vertical",
                      overflow: "hidden",
                      lineHeight: 1.4,
                    }}
                  >
                    {tk.reason}
                  </div>
                  <div
                    className="mono"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      fontSize: 10.5,
                      color: "var(--text-muted)",
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {tk.profileId} · {tkNodeLabel}
                    </span>
                    <span style={{ flexShrink: 0 }}>{formatRelativeTime(tk.createdAt)}</span>
                  </div>
                </button>
              );
            })
          )}
        </section>

        {/* Section 2: Saved Login-State Profiles */}
        <section className="browser-rail-section" data-testid="browser-rail-profiles">
          <div className="browser-rail-heading">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
              <ShieldCheck size={12} />
              <span>已保存登录态档案 ({profiles.length})</span>
            </span>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              style={{ height: 20, padding: "0 4px" }}
              onClick={() => void onRefreshProfiles(nodeId)}
              disabled={!nodeOnline || !browserCapable || profilesLoading}
              title="刷新档案列表"
            >
              <RefreshCw size={11} className={profilesLoading ? "nous-spin" : undefined} />
            </button>
          </div>

          {profiles.length === 0 && !profilesLoading && (
            <div
              style={{
                fontSize: 11.5,
                color: "var(--text-muted)",
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-surface)",
                border: "1px dashed var(--border-hairline)",
              }}
            >
              {nodeOnline && browserCapable
                ? "当前节点尚无保存档案，可点击下方按钮创建 work-sso 等档案。"
                : "选择已就绪的在线节点查看登录态档案。"}
            </div>
          )}

          {profiles.map((p) => {
            const ssoStatus = p.lastSsoHealth?.status ?? p.meta?.lastSsoStatus ?? null;
            const checkedAt = p.lastSsoHealth?.checkedAt ?? p.meta?.lastCheckedAt ?? null;
            const isSelected = p.profileId === profileId.trim();
            const statusBadge = getProfileSsoStatusBadge(ssoStatus);
            const launchModeMeta =
              p.launchMode === "headed" || p.launchMode === "attach"
                ? getBrowserLaunchModeMeta(p.launchMode)
                : null;

            return (
              <div
                key={p.profileId}
                className="browser-profile-card"
                data-active={isSelected}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  <span
                    className="mono"
                    style={{
                      fontSize: 12,
                      fontWeight: 600,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={p.profileId}
                  >
                    {p.profileId}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    {launchModeMeta && (
                      <span className={`ui-badge ${launchModeMeta.badgeClass}`.trim()}>
                        {launchModeMeta.label}
                      </span>
                    )}
                    <span className={`ui-badge ${statusBadge.cls}`.trim()}>
                      {statusBadge.label}
                    </span>
                  </span>
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    fontSize: 11,
                    color: "var(--text-muted)",
                  }}
                >
                  <span>
                    {p.activeLeaseCount > 0 ? `${p.activeLeaseCount} 个活动标签` : "空闲"}
                  </span>
                  <span>{checkedAt ? formatRelativeTime(checkedAt) : "从未检查"}</span>
                </div>

                {p.meta?.checkUrl && (
                  <div
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color: "var(--text-faint)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={p.meta.checkUrl}
                  >
                    {p.meta.checkUrl}
                  </div>
                )}

                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-subtle ui-btn-xs"
                    style={{ flex: 1 }}
                    disabled={!nodeOnline || !browserCapable || probingProfileId === p.profileId}
                    onClick={() => void handleSsoProbeProfile(p)}
                  >
                    {probingProfileId === p.profileId ? (
                      <Loader2 size={11} className="nous-spin" />
                    ) : (
                      <ShieldCheck size={11} />
                    )}
                    <span>检查</span>
                  </button>
                  <button
                    type="button"
                    className={`ui-btn ${isSelected ? "ui-btn-selected" : "ui-btn-subtle"} ui-btn-xs`}
                    style={{ flex: 1 }}
                    disabled={!nodeOnline || !browserCapable || connecting}
                    onClick={() => void onOpenProfile(p.profileId)}
                  >
                    <MonitorPlay size={11} />
                    <span>打开</span>
                  </button>
                </div>
              </div>
            );
          })}

          {/* Inline [+ 新建登录态档案] Creator */}
          {!showCreateProfile ? (
            <button
              id="browser-new-profile-toggle"
              type="button"
              className="ui-btn ui-btn-subtle ui-btn-sm"
              style={{ width: "100%", justifyContent: "center" }}
              disabled={!nodeOnline || !browserCapable}
              onClick={() => {
                setNewProfileId(profiles.some((p) => p.profileId === "work-sso") ? "" : "work-sso");
                setShowCreateProfile(true);
              }}
            >
              <Plus size={13} />
              <span>新建登录态档案</span>
            </button>
          ) : (
            <form
              onSubmit={(e) => void handleCreateProfile(e)}
              style={{
                border: "1px solid var(--border-strong)",
                borderRadius: "var(--radius-md)",
                padding: 10,
                background: "var(--bg-surface)",
                display: "flex",
                flexDirection: "column",
                gap: 7,
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 600 }}>新建登录态档案</div>
              <input
                id="browser-new-profile-id"
                className="ui-input mono"
                placeholder="档案名 (如 work-sso)"
                value={newProfileId}
                onChange={(e) => setNewProfileId(e.target.value)}
                required
              />
              <input
                id="browser-new-profile-check-url"
                className="ui-input mono"
                placeholder="登录态检查 URL (可选)"
                value={newCheckUrl}
                onChange={(e) => setNewCheckUrl(e.target.value)}
              />
              <input
                id="browser-new-profile-init-url"
                className="ui-input mono"
                placeholder="初始打开网址 (可选)"
                value={newInitialUrl}
                onChange={(e) => setNewInitialUrl(e.target.value)}
              />
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="submit"
                  className="ui-btn ui-btn-primary ui-btn-xs"
                  style={{ flex: 1 }}
                  disabled={creatingProfile}
                >
                  {creatingProfile ? <Loader2 size={11} className="nous-spin" /> : <Check size={11} />}
                  <span>保存</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  onClick={() => setShowCreateProfile(false)}
                >
                  取消
                </button>
              </div>
            </form>
          )}
        </section>
      </aside>
    </>
  );
}
