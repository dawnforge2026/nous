import { lazy, Suspense, type FormEvent } from "react";
import {
  AlertTriangle,
  Download,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Shield,
  ShieldOff,
  Trash2,
} from "lucide-react";
import type {
  BotSummary,
  HubHookRecord,
  HubHookRunRecord,
  NodeSummary,
  RelayPeerRecord,
  RelayStatusResponse,
  ResolvedTheme,
} from "../../lib/api.js";
import type { WebBundleStatus } from "../../lib/tauri-bridge.js";
import { dispatchOpenTemplateManager } from "../../lib/prompt-templates.js";
import { CustomQuotaProvidersSection } from "../../components/CustomQuotaProvidersSection.js";
import { LifecycleHooksStudio } from "../../components/LifecycleHooksStudio.js";
import { SecurityGovernancePanel } from "../../components/SecurityGovernancePanel.js";
import { WEB_APP_VERSION } from "../../components/UpdateBanner.js";
import {
  formatBundleBuiltAt,
  getScopeBadgeClass,
  normalizePeerScopes,
} from "./helpers.js";

const LazyBotKnowledgeEditor = lazy(() =>
  import("../../components/BotKnowledgeEditor.js").then((m) => ({
    default: m.BotKnowledgeEditor,
  })),
);

function KnowledgeEditorSkeleton() {
  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="nous-skeleton" style={{ height: 28, width: "48%" }} />
      <div className="nous-skeleton" style={{ height: 260, width: "100%" }} />
    </div>
  );
}

export interface InvariantsSettingsSectionProps {
  hubUrl: string;
  resolvedTheme: ResolvedTheme;
  onDirtyChange: (dirty: boolean) => void;
}

export function InvariantsSettingsSection({
  hubUrl,
  resolvedTheme,
  onDirtyChange,
}: InvariantsSettingsSectionProps) {
  return (
    <div className="v2-settings-content-full" data-testid="settings-section-invariants">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Shield size={15} color="var(--status-warn)" />
          <strong style={{ fontSize: 13.5 }}>
            全局硬约束与共享技能（<code className="mono" style={{ fontSize: 12.5 }}>global/INVARIANTS.md</code>）
          </strong>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
            规则将注入全体 Bot 系统提示词，保存需勾选二次确认并通过 Secret Guard 与容量校验。
          </span>
          <button
            type="button"
            data-testid="settings-templates-btn"
            className="ui-btn ui-btn-subtle ui-btn-xs"
            onClick={() => dispatchOpenTemplateManager({ botId: null })}
          >
            <span>管理提示词模板</span>
          </button>
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0 }}>
        <Suspense fallback={<KnowledgeEditorSkeleton />}>
          <LazyBotKnowledgeEditor
            hubUrl={hubUrl}
            botId={null}
            theme={resolvedTheme}
            onDirtyChange={onDirtyChange}
          />
        </Suspense>
      </div>
    </div>
  );
}

export interface AdvancedSettingsSectionProps {
  hubUrl: string;
  isDesktop: boolean;
  nodes: NodeSummary[];
  bots: BotSummary[];
  claudeOAuthManualCheckEnabled: boolean;
  quotaPolicyLoading: boolean;
  quotaPolicySaving: boolean;
  onToggleClaudeOAuthManualCheck: () => void | Promise<void>;
  savedUpdaterEndpoint: string;
  updaterEndpointDraft: string;
  updaterDirty: boolean;
  onChangeUpdaterEndpointDraft: (value: string) => void;
  onSaveUpdaterEndpoint: (e: FormEvent) => void;
  onResetUpdaterEndpoint: () => void;
  onCheckUpdates: () => void;
  bundleStatus: WebBundleStatus | null;
  bundleFollowBusy: boolean;
  bundleSyncBusy: boolean;
  bundleResetBusy: boolean;
  onToggleWebBundleFollow: () => void | Promise<void>;
  onSyncHubWebBundle: () => void | Promise<void>;
  onResetWebBundle: () => void | Promise<void>;
  hooksList: HubHookRecord[];
  hookRuns: HubHookRunRecord[];
  hooksLoading: boolean;
  onRefreshHooks: () => void | Promise<void>;
  relayStatus: RelayStatusResponse | null;
  relayPeers: RelayPeerRecord[];
  relayLoading: boolean;
  relayRevokingId: string | null;
  relayUpdatingAdminId: string | null;
  showPairPeerForm: boolean;
  pairLabelDraft: string;
  pairKeyDraft: string;
  pairingPeer: boolean;
  onTogglePairPeerForm: () => void;
  onClosePairPeerForm: () => void;
  onChangePairLabelDraft: (value: string) => void;
  onChangePairKeyDraft: (value: string) => void;
  onPairRelayPeer: (e: FormEvent) => void | Promise<void>;
  onRefreshRelay: () => void | Promise<void>;
  onToggleRelayPeerAdmin: (peer: RelayPeerRecord) => void | Promise<void>;
  onRevokeRelayPeer: (peer: RelayPeerRecord) => void | Promise<void>;
}

export function AdvancedSettingsSection({
  hubUrl,
  isDesktop,
  nodes,
  bots,
  claudeOAuthManualCheckEnabled,
  quotaPolicyLoading,
  quotaPolicySaving,
  onToggleClaudeOAuthManualCheck,
  savedUpdaterEndpoint,
  updaterEndpointDraft,
  updaterDirty,
  onChangeUpdaterEndpointDraft,
  onSaveUpdaterEndpoint,
  onResetUpdaterEndpoint,
  onCheckUpdates,
  bundleStatus,
  bundleFollowBusy,
  bundleSyncBusy,
  bundleResetBusy,
  onToggleWebBundleFollow,
  onSyncHubWebBundle,
  onResetWebBundle,
  hooksList,
  hookRuns,
  hooksLoading,
  onRefreshHooks,
  relayStatus,
  relayPeers,
  relayLoading,
  relayRevokingId,
  relayUpdatingAdminId,
  showPairPeerForm,
  pairLabelDraft,
  pairKeyDraft,
  pairingPeer,
  onTogglePairPeerForm,
  onClosePairPeerForm,
  onChangePairLabelDraft,
  onChangePairKeyDraft,
  onPairRelayPeer,
  onRefreshRelay,
  onToggleRelayPeerAdmin,
  onRevokeRelayPeer,
}: AdvancedSettingsSectionProps) {
  const isHotReloadActive =
    bundleStatus?.source === "hub" || Boolean(bundleStatus?.activeBundleId);
  const formattedBundleBuiltAt = formatBundleBuiltAt(bundleStatus?.activeBuiltAt);

  return (
    <div className="v2-settings-content" data-testid="settings-section-advanced">
      <div className="v2-settings-stack">
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>高级与开发者</h2>
          <p className="nous-studio-section-desc" style={{ margin: "4px 0 0" }}>
            Provider 配额账号安全策略、内网更新镜像源、桌面端 Web Bundle 热载与 Hub 生命周期 Hooks 审计。
          </p>
        </div>

        {/* Account-Safe Provider Quota Policy (Claude Opt-In Manual OAuth Check — Default OFF) */}
        <section className="v2-settings-card nous-studio-card" data-testid="settings-claude-oauth-quota-card">
          <div className="v2-settings-row">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div
                className="v2-settings-row-title"
                style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
              >
                <Shield size={14} color="var(--accent-primary)" />
                <span>Claude Manual OAuth Quota Check（手动 OAuth 配额查询）</span>
                <span
                  className={`ui-badge ${claudeOAuthManualCheckEnabled ? "ui-badge-warn" : "ui-badge-ok"}`}
                  style={{ fontSize: 10 }}
                >
                  {claudeOAuthManualCheckEnabled ? "已开启 · 仅手动点击触发" : "默认关闭 · 零额外请求"}
                </span>
              </div>
              <div className="v2-settings-row-desc" style={{ marginTop: 4 }}>
                默认使用<strong>被动会话模式（Passive Session）</strong>：仅从 Claude ACP 会话事件自动采集配额读数，不发起任何额外 HTTP 请求。开启后仅在您手动点击配额面板中的「手动检查」时查询一次（内置 60 秒最小间隔、HTTP 429 指数退避 5m→15m→30m→60m 与 401/403 凭证变更前熔断）；<strong>永不后台轮询，也绝不执行直连 cloudcode-pa 或 wham/usage 抓取</strong>。
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={claudeOAuthManualCheckEnabled}
              aria-label="Claude Manual OAuth Quota Check"
              data-testid="settings-claude-oauth-toggle"
              disabled={quotaPolicyLoading || quotaPolicySaving}
              className="v2-settings-toggle"
              data-checked={claudeOAuthManualCheckEnabled ? "true" : "false"}
              onClick={() => void onToggleClaudeOAuthManualCheck()}
            >
              <span aria-hidden="true" className="v2-settings-toggle-knob" />
            </button>
          </div>
        </section>

        <CustomQuotaProvidersSection hubUrl={hubUrl} nodes={nodes} />

        {/* Intranet / Custom Update Feed Endpoint (`nous.updaterEndpoint`) */}
        <section className="v2-settings-card nous-studio-card">
          <div className="nous-studio-section-head">
            <div className="nous-studio-section-title" style={{ fontSize: 14 }}>
              <Link2 size={15} color="var(--accent-primary)" />
              <span>内网更新源地址</span>
              <code className="ui-badge mono">nous.updaterEndpoint</code>
            </div>
            <button type="button" className="ui-btn ui-btn-subtle ui-btn-xs" onClick={onCheckUpdates}>
              <Download size={12} />
              <span>立即检查更新</span>
            </button>
          </div>
          <form onSubmit={onSaveUpdaterEndpoint} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              id="settings-updater-endpoint-input"
              aria-label="内网更新源地址 (nous.updaterEndpoint)"
              className="ui-input mono"
              style={{ flex: 1, minWidth: 240 }}
              placeholder="留空使用默认官方源，例如 https://mirror.internal/nous/latest.json"
              value={updaterEndpointDraft}
              onChange={(e) => onChangeUpdaterEndpointDraft(e.target.value)}
            />
            <button
              type="submit"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={!updaterDirty}
            >
              <Save size={13} />
              <span>保存</span>
            </button>
            {(savedUpdaterEndpoint || updaterEndpointDraft) && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                onClick={onResetUpdaterEndpoint}
                title="恢复默认更新源"
              >
                <RotateCcw size={13} />
                <span>恢复默认</span>
              </button>
            )}
          </form>
          <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            适用于内网隔离或自托管镜像环境：填入指向 Tauri <code className="mono">latest.json</code> 的 HTTP/HTTPS 地址并持久化到本地{" "}
            <code className="mono">nous.updaterEndpoint</code>。
          </div>
        </section>

        {/* Desktop Web-Bundle Hot-Reload from Hub (desktop-only) */}
        {isDesktop && (
          <section data-testid="web-bundle-hot-reload-card" className="v2-settings-card nous-studio-card">
            <div className="nous-studio-section-title" style={{ fontSize: 14, flexWrap: "wrap" }}>
              <Layers size={15} color="var(--accent-primary)" />
              <span>前端热载（跟随 Hub 最新界面）</span>
              {bundleStatus?.source === "hub" && bundleStatus.activeShortId ? (
                <span className="ui-badge ui-badge-ok mono" title={bundleStatus.activeHubUrl ?? undefined}>
                  热载 Hub #{bundleStatus.activeShortId}
                </span>
              ) : (
                <span className="ui-badge mono">
                  内置 v{bundleStatus?.builtinVersion || WEB_APP_VERSION}
                </span>
              )}
              {bundleStatus?.source === "hub" && formattedBundleBuiltAt && (
                <span style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 400 }}>
                  构建于 {formattedBundleBuiltAt}
                </span>
              )}
            </div>

            {bundleStatus?.lastRollbackReason && (
              <div
                role="alert"
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--status-warn-bg)",
                  border: "1px solid color-mix(in srgb, var(--status-warn) 35%, transparent)",
                  color: "var(--status-warn)",
                  fontSize: 12,
                  lineHeight: 1.5,
                }}
              >
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div style={{ fontWeight: 600 }}>已触发自动回滚保护</div>
                  <div>{bundleStatus.lastRollbackReason}</div>
                </div>
              </div>
            )}

            <div className="v2-settings-row">
              <div style={{ flex: 1, minWidth: 220 }}>
                <div className="v2-settings-row-title">跟随当前 Hub 自动热载最新前端</div>
                <div className="v2-settings-row-desc">
                  开启后将在启动或切换 Hub 时自动校验 SHA-256 并通过 <code className="mono">nous-app</code> 热切界面（含 10 秒看门狗自动回滚）。
                </div>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)", minWidth: 44, textAlign: "right" }}>
                  {bundleStatus?.followHub ? "已开启" : "已关闭"}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(bundleStatus?.followHub)}
                  aria-label="跟随当前 Hub 自动热载最新前端"
                  className="v2-settings-toggle"
                  disabled={bundleFollowBusy || bundleSyncBusy || bundleResetBusy}
                  onClick={() => void onToggleWebBundleFollow()}
                >
                  <span aria-hidden="true" className="v2-settings-toggle-knob" />
                </button>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={bundleSyncBusy || bundleResetBusy || !hubUrl}
                onClick={() => void onSyncHubWebBundle()}
              >
                {bundleSyncBusy ? <Loader2 size={13} className="nous-spin" /> : <RefreshCw size={13} />}
                <span>{bundleSyncBusy ? "同步校验中..." : "立即同步 Hub 前端"}</span>
              </button>
              {isHotReloadActive && (
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-sm"
                  disabled={bundleResetBusy || bundleSyncBusy}
                  onClick={() => void onResetWebBundle()}
                >
                  <RotateCcw size={13} />
                  <span>{bundleResetBusy ? "回退中..." : "回退内置前端"}</span>
                </button>
              )}
            </div>
          </section>
        )}

        {/* Security Redlines Overview (3 active Hub redlines + quick jump to Lifecycle Hooks Studio) */}
        <SecurityGovernancePanel hubUrl={hubUrl} bots={bots} />

        {/* Hub Lifecycle Hooks Studio (Create/Edit/Delete + Dry-Run Tester + Filterable Audit Explorer) */}
        <LifecycleHooksStudio
          hubUrl={hubUrl}
          hooks={hooksList}
          runs={hookRuns}
          loading={hooksLoading}
          onRefresh={onRefreshHooks}
          onHooksMutated={onRefreshHooks}
        />

        {/* Layer 4 Hard Isolation: Optional Self-Hosted E2EE Relay (STRICTLY HIDDEN on work / intranet_only Hubs) */}
        {relayStatus?.allowed === true && (
          <section data-testid="e2ee-relay-panel" className="v2-settings-card nous-studio-card">
            <div className="nous-studio-section-head">
              <div className="nous-studio-section-title" style={{ fontSize: 14, flexWrap: "wrap" }}>
                <Lock size={15} color="var(--accent-primary)" />
                <span>Optional Self-Hosted E2EE Relay</span>
                <span className={`ui-badge mono ${relayStatus.state === "connected" ? "ui-badge-ok" : ""}`}>
                  {relayStatus.enabled ? relayStatus.state : "disabled"}
                </span>
                <span className="ui-badge mono">{relayStatus.portKind}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <button
                  type="button"
                  className={`ui-btn ui-btn-xs ${showPairPeerForm ? "ui-btn-selected" : "ui-btn-subtle"}`}
                  onClick={onTogglePairPeerForm}
                >
                  <Plus size={12} />
                  <span>配对设备</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  disabled={relayLoading}
                  onClick={() => void onRefreshRelay()}
                >
                  {relayLoading ? <Loader2 size={12} className="nous-spin" /> : <RefreshCw size={12} />}
                  <span>刷新</span>
                </button>
              </div>
            </div>

            <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              仅限非工作域（<code className="mono">home</code>）使用的零知识端到端加密中继（Ed25519 + X25519 + AES-256-GCM）。盲中继仅转发密文帧，无法解密任何会话数据。
            </div>

            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 4,
                padding: "10px 12px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                fontSize: 12,
              }}
            >
              <div>
                <span style={{ color: "var(--text-muted)" }}>Relay URL: </span>
                <code className="mono">{relayStatus.relayUrl || "未配置 (NullCloudPort)"}</code>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <KeyRound size={12} color="var(--text-muted)" />
                <span style={{ color: "var(--text-muted)" }}>Hub Ed25519 Fingerprint: </span>
                <code className="mono" style={{ wordBreak: "break-all" }}>
                  {relayStatus.hubFingerprint || "未启用中继密钥"}
                </code>
              </div>
            </div>

            {showPairPeerForm && (
              <form
                onSubmit={(e) => void onPairRelayPeer(e)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: 12,
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <input
                  className="ui-input"
                  placeholder="设备名称（例如 Personal Laptop）"
                  value={pairLabelDraft}
                  onChange={(e) => onChangePairLabelDraft(e.target.value)}
                />
                <textarea
                  className="ui-input mono"
                  rows={3}
                  placeholder="-----BEGIN PUBLIC KEY-----&#10;...&#10;-----END PUBLIC KEY-----"
                  value={pairKeyDraft}
                  onChange={(e) => onChangePairKeyDraft(e.target.value)}
                />
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="submit" className="ui-btn ui-btn-primary ui-btn-sm" disabled={pairingPeer}>
                    {pairingPeer ? <Loader2 size={13} className="nous-spin" /> : <KeyRound size={13} />}
                    <span>保存配对公钥</span>
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-sm"
                    onClick={onClosePairPeerForm}
                  >
                    取消
                  </button>
                </div>
              </form>
            )}

            {relayPeers.length === 0 ? (
              <div
                style={{
                  fontSize: 12,
                  color: "var(--text-muted)",
                  padding: "10px 12px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px dashed var(--border-hairline)",
                }}
              >
                暂无已配对远端设备。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {relayPeers.map((peer) => {
                  const scopes = normalizePeerScopes(peer.scopes);
                  const hasAdmin = scopes.includes("admin");
                  const isBusy =
                    relayRevokingId === peer.peerId || relayUpdatingAdminId === peer.peerId;
                  return (
                    <div
                      key={peer.peerId}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 12,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <strong>{peer.label}</strong>
                          <code className="ui-badge mono">{peer.peerId}</code>
                          <span className={`ui-badge mono ${peer.status === "active" ? "ui-badge-ok" : ""}`}>
                            {peer.status}
                          </span>
                          <span
                            data-testid={`relay-peer-scopes-${peer.peerId}`}
                            style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
                          >
                            {scopes.map((scope) => (
                              <span key={scope} className={getScopeBadgeClass(scope)}>
                                {scope}
                              </span>
                            ))}
                          </span>
                        </div>
                        <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                          {peer.fingerprint}
                        </code>
                      </div>
                      {peer.status === "active" && (
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            data-testid={`relay-peer-toggle-admin-${peer.peerId}`}
                            className="ui-btn ui-btn-subtle ui-btn-xs"
                            disabled={isBusy}
                            onClick={() => void onToggleRelayPeerAdmin(peer)}
                          >
                            {relayUpdatingAdminId === peer.peerId ? (
                              <Loader2 size={12} className="nous-spin" />
                            ) : hasAdmin ? (
                              <ShieldOff size={12} />
                            ) : (
                              <Shield size={12} />
                            )}
                            <span>{hasAdmin ? "Revoke Admin" : "Grant Admin"}</span>
                          </button>
                          <button
                            type="button"
                            className="ui-btn ui-btn-subtle ui-btn-xs"
                            disabled={isBusy}
                            onClick={() => void onRevokeRelayPeer(peer)}
                          >
                            {relayRevokingId === peer.peerId ? (
                              <Loader2 size={12} className="nous-spin" />
                            ) : (
                              <Trash2 size={12} />
                            )}
                            <span>Revoke</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
