import type { FormEvent, ReactNode } from "react";
import {
  AlertTriangle,
  Bookmark,
  Check,
  Copy,
  Loader2,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Server,
  Shield,
  ShieldOff,
  Smartphone,
  Trash2,
  Wifi,
  X,
} from "lucide-react";
import {
  encodePairingUri,
  type ClientDeviceRecord,
  type PairingTicketResponse,
  type SavedHubBookmark,
} from "../../lib/api.js";
import {
  bookmarkMatchesHubUrl,
  isDualEndpointBookmark,
  type HubTransportKind,
} from "../../lib/hub-endpoint-resolver.js";
import type { LocalProfileSummary } from "../../lib/tauri-bridge.js";
import { FederationDashboardPanel } from "../../components/FederationDashboardPanel.js";
import { HubMaintenancePanel } from "../../components/HubMaintenancePanel.js";
import { QrCodeSvg } from "../../components/QrCodeSvg.js";
import { getScopeBadgeClass, normalizePeerScopes } from "./helpers.js";

export interface HubAndFederationSettingsSectionProps {
  hubUrl: string;
  activeProfile: string;
  hubTransport?: HubTransportKind | null;
  reprobingLan?: boolean;
  canReprobeLan?: boolean;
  onReprobeLan?: () => Promise<unknown> | void;
  networkKind: string;
  urlDraft: string;
  normalizedCurrentHub: string;
  probingHubUrl: boolean;
  isDesktop: boolean;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  addingBookmark: boolean;
  bookmarkFormSlot: ReactNode;
  clientDevices: ClientDeviceRecord[];
  devicesLoading: boolean;
  deviceRevokingId: string | null;
  deviceUpdatingAdminId: string | null;
  pairingGrantAdmin: boolean;
  pairingTicket: PairingTicketResponse | null;
  pairingTicketBusy: boolean;
  pairingSecondsLeft: number;
  pairingUriCopied: boolean;
  onChangeUrlDraft: (value: string) => void;
  onSaveUrl: (e: FormEvent) => void | Promise<void>;
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onToggleAddBookmark: () => void;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onRemoveBookmark: (bookmark: SavedHubBookmark) => void | Promise<void>;
  onChangePairingGrantAdmin: (grantAdmin: boolean) => void;
  onGeneratePairingTicket: () => void | Promise<void>;
  onRefreshClientDevices: () => void | Promise<void>;
  onClosePairingTicket: () => void;
  onCopyPairingUri: (uri: string) => void | Promise<void>;
  onToggleClientDeviceAdmin: (device: ClientDeviceRecord) => void | Promise<void>;
  onRevokeClientDevice: (device: ClientDeviceRecord) => void | Promise<void>;
  onOpenSession?: (sessionId: string) => void;
}

export function HubAndFederationSettingsSection({
  hubUrl,
  activeProfile,
  hubTransport = null,
  reprobingLan = false,
  canReprobeLan = false,
  onReprobeLan,
  networkKind,
  urlDraft,
  normalizedCurrentHub,
  probingHubUrl,
  isDesktop,
  localProfiles,
  savedHubs,
  addingBookmark,
  bookmarkFormSlot,
  clientDevices,
  devicesLoading,
  deviceRevokingId,
  deviceUpdatingAdminId,
  pairingGrantAdmin,
  pairingTicket,
  pairingTicketBusy,
  pairingSecondsLeft,
  pairingUriCopied,
  onChangeUrlDraft,
  onSaveUrl,
  onConnectLocalProfile,
  onToggleAddBookmark,
  onConnectSavedHub,
  onRemoveBookmark,
  onChangePairingGrantAdmin,
  onGeneratePairingTicket,
  onRefreshClientDevices,
  onClosePairingTicket,
  onCopyPairingUri,
  onToggleClientDeviceAdmin,
  onRevokeClientDevice,
  onOpenSession,
}: HubAndFederationSettingsSectionProps) {
  return (
    <div className="v2-settings-content" data-testid="settings-section-hub">
      <div className="v2-settings-stack">
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>Hub 与连接</h2>
          <p className="nous-studio-section-desc" style={{ margin: "4px 0 0" }}>
            管理当前连接的 Nous Hub 地址、移动端扫码配对、本机多实例 Profile 与多环境快捷书签。
          </p>
        </div>

        <section className="v2-settings-card nous-studio-card">
          <div className="nous-studio-section-head">
            <div className="nous-studio-section-title" style={{ fontSize: 14, flexWrap: "wrap" }}>
              <Server size={15} color="var(--accent-primary)" />
              <span>当前 Hub 连接</span>
              <span className="ui-badge mono">{activeProfile}</span>
              {hubTransport === "lan" ? (
                <span
                  data-testid="settings-hub-transport-badge"
                  data-transport="lan"
                  className="ui-badge mono"
                  style={{ color: "var(--status-ok, #16a34a)" }}
                  title="局域网直连传输 (LAN Direct)"
                >
                  <Wifi size={11} /> LAN
                </span>
              ) : hubTransport === "relay" ? (
                <span
                  data-testid="settings-hub-transport-badge"
                  data-transport="relay"
                  className="ui-badge mono"
                  style={{ color: "var(--status-warn, #d97706)" }}
                  title="端到端加密中继传输 (E2EE Relay)"
                >
                  <Radio size={11} /> Relay
                </span>
              ) : networkKind === "private_lan" ? (
                <span className="ui-badge" title="RFC1918 局域网 / Tailscale 私有网络直连">
                  <Wifi size={11} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                </span>
              ) : null}
              {hubTransport === "relay" && canReprobeLan && onReprobeLan && (
                <button
                  type="button"
                  data-testid="settings-reprobe-lan-btn"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  disabled={reprobingLan}
                  onClick={() => void onReprobeLan()}
                >
                  <RefreshCw size={11} className={reprobingLan ? "nous-spin" : undefined} />
                  <span>{reprobingLan ? "探测中..." : "重新探测 LAN"}</span>
                </button>
              )}
            </div>
          </div>

          <form onSubmit={(e) => void onSaveUrl(e)} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input
              className="ui-input mono"
              style={{ flex: 1, minWidth: 240 }}
              value={urlDraft}
              onChange={(e) => onChangeUrlDraft(e.target.value)}
            />
            <button
              type="submit"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={probingHubUrl || urlDraft.trim().replace(/\/$/, "") === normalizedCurrentHub}
            >
              {probingHubUrl ? "探测连接中..." : "探测并切换"}
            </button>
          </form>

          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
            切换前会先静默探测目标 Hub 连通性，地址不可达时自动保留当前在线连接与认证 Token。
          </div>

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

          {isDesktop && localProfiles.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", paddingTop: 6, borderTop: "1px solid var(--border-hairline)" }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>本机 Profile：</span>
              {localProfiles.map((p) => {
                const isActive = p.profile === activeProfile && p.hubUrl === hubUrl;
                return (
                  <button
                    key={p.profile}
                    type="button"
                    aria-pressed={isActive}
                    className={`ui-btn ui-btn-xs ${isActive ? "ui-btn-selected" : "ui-btn-subtle"}`}
                    onClick={() => void onConnectLocalProfile(p)}
                  >
                    {p.profile} ({p.hubUrl})
                  </button>
                );
              })}
            </div>
          )}

          <div style={{ borderTop: "1px solid var(--border-hairline)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "var(--text-secondary)" }}>
                <Bookmark size={13} />
                <span>已保存 Hub 书签 ({savedHubs.length})</span>
              </div>
              <button
                type="button"
                className={`ui-btn ui-btn-xs ${addingBookmark ? "ui-btn-selected" : "ui-btn-subtle"}`}
                onClick={onToggleAddBookmark}
              >
                <Plus size={12} />
                <span>{addingBookmark ? "收起" : "新增书签"}</span>
              </button>
            </div>

            {addingBookmark && bookmarkFormSlot}

            {savedHubs.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {savedHubs.map((bm) => {
                  const isCurrent = bookmarkMatchesHubUrl(bm, hubUrl);
                  const dual = isDualEndpointBookmark(bm);
                  return (
                    <div
                      key={bm.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: isCurrent ? "var(--bg-active)" : "var(--bg-subtle)",
                        border: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span>{bm.name}</span>
                          {dual && <span className="ui-badge mono" style={{ fontSize: 10 }}>LAN/Relay</span>}
                          {isCurrent && <span className="ui-badge ui-badge-ok">当前连接</span>}
                        </div>
                        <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {bm.lanUrl && bm.fallbackUrl
                            ? `LAN: ${bm.lanUrl} · Relay: ${bm.fallbackUrl}`
                            : bm.hubUrl}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {!isCurrent && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-subtle ui-btn-xs"
                            onClick={() => void onConnectSavedHub(bm)}
                          >
                            切换
                          </button>
                        )}
                        <button
                          type="button"
                          className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                          aria-label={`删除书签 ${bm.name}`}
                          onClick={() => void onRemoveBookmark(bm)}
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

        {/* Mobile Devices & QR Pairing (Craft 3.0 4-Plane card) */}
        <section data-testid="mobile-devices-panel" className="v2-settings-card nous-studio-card">
          <div className="nous-studio-section-head">
            <div className="nous-studio-section-title" style={{ fontSize: 14, flexWrap: "wrap" }}>
              <Smartphone size={15} color="var(--accent-primary)" />
              <span>移动端设备与扫码配对</span>
              <span className="ui-badge mono">
                {clientDevices.filter((d) => d.status === "active").length} 台已配对
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                data-testid="pair-mobile-device-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={pairingTicketBusy || !hubUrl}
                onClick={() => void onGeneratePairingTicket()}
              >
                {pairingTicketBusy ? (
                  <Loader2 size={12} className="nous-spin" />
                ) : (
                  <QrCode size={12} />
                )}
                <span>配对移动端设备</span>
              </button>
              <button
                type="button"
                data-testid="refresh-mobile-devices-btn"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                disabled={devicesLoading || !hubUrl}
                onClick={() => void onRefreshClientDevices()}
              >
                {devicesLoading ? (
                  <Loader2 size={12} className="nous-spin" />
                ) : (
                  <RefreshCw size={12} />
                )}
                <span>刷新</span>
              </button>
            </div>
          </div>

          <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            通过 60 秒一次性 Ed25519 二维码凭据配对原生移动端客户端。每台设备拥有独立作用域凭据，支持随时即时吊销。
          </div>

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              padding: "8px 10px",
              borderRadius: "var(--radius-sm)",
              border: pairingGrantAdmin
                ? "1px solid color-mix(in srgb, var(--status-warn) 45%, var(--border-hairline))"
                : "1px solid var(--border-hairline)",
              background: pairingGrantAdmin ? "var(--status-warn-bg)" : "var(--bg-subtle)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            <input
              type="checkbox"
              data-testid="pairing-grant-admin-toggle"
              checked={pairingGrantAdmin}
              onChange={(e) => onChangePairingGrantAdmin(e.target.checked)}
              style={{ marginTop: 2, accentColor: "var(--accent-primary)", cursor: "pointer" }}
            />
            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontWeight: 600 }}>
                <span>Grant Admin Scope（授予管理员权限）</span>
                <span className={`ui-badge mono ${pairingGrantAdmin ? "ui-badge-warn" : ""}`}>
                  {pairingGrantAdmin ? "full + admin" : "full"}
                </span>
              </div>
              <div
                style={{
                  fontSize: 11.5,
                  lineHeight: 1.45,
                  color: pairingGrantAdmin ? "var(--status-warn)" : "var(--text-muted)",
                }}
              >
                默认关闭（仅 <code className="mono">full</code> 会话权限）。开启后允许该设备执行 CLI 升级、设备配对与 Hub 生命周期操作。
              </div>
            </div>
          </label>

          {pairingTicket && (() => {
            const pairingUri = encodePairingUri(pairingTicket.qrPayload);
            const hasRelay = Boolean(pairingTicket.qrPayload.relay);
            const expired = pairingSecondsLeft <= 0;
            return (
              <div
                data-testid="mobile-pairing-modal"
                style={{
                  border: "1px solid var(--border-strong)",
                  borderRadius: "var(--radius-md)",
                  padding: 16,
                  background: "var(--bg-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>使用 Nous 移动端扫码配对</strong>
                    <span
                      data-testid="mobile-pairing-mode-badge"
                      data-mode={hasRelay ? "relay" : "direct"}
                      className={`ui-badge mono ${hasRelay ? "ui-badge-ok" : ""}`}
                    >
                      {hasRelay ? "直连 + 中继" : "仅局域网直连"}
                    </span>
                    <span
                      data-testid="mobile-pairing-countdown"
                      className="ui-badge mono"
                      style={{
                        color: expired ? "var(--status-danger)" : undefined,
                      }}
                    >
                      {expired ? "已过期" : `有效期剩余 ${pairingSecondsLeft}s`}
                    </span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      disabled={pairingTicketBusy}
                      onClick={() => void onGeneratePairingTicket()}
                    >
                      <RefreshCw size={12} />
                      <span>重新生成</span>
                    </button>
                    <button
                      type="button"
                      aria-label="关闭配对二维码"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={onClosePairingTicket}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    gap: 16,
                    alignItems: "center",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ opacity: expired ? 0.35 : 1, flexShrink: 0 }}>
                    <QrCodeSvg value={pairingUri} sizePx={248} />
                  </div>
                  <div
                    style={{
                      flex: "1 1 240px",
                      minWidth: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <span style={{ color: "var(--text-muted)" }}>实例 / 网络边界：</span>
                      <code className="mono">
                        {pairingTicket.qrPayload.profile} ({pairingTicket.qrPayload.networkBoundary})
                      </code>
                    </div>
                    <div>
                      <span style={{ color: "var(--text-muted)" }}>直连地址：</span>
                      <code className="mono" style={{ wordBreak: "break-all" }}>
                        {pairingTicket.qrPayload.directUrls.join(", ") || hubUrl}
                      </code>
                    </div>
                    <div>
                      <span style={{ color: "var(--text-muted)" }}>中继通道：</span>
                      <code className="mono" style={{ wordBreak: "break-all" }}>
                        {pairingTicket.qrPayload.relay
                          ? pairingTicket.qrPayload.relay.url
                          : "未启用（仅局域网直连）"}
                      </code>
                    </div>
                    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                      <input
                        data-testid="mobile-pairing-uri-input"
                        readOnly
                        className="ui-input mono"
                        style={{ fontSize: 11, flex: 1, minWidth: 0 }}
                        value={pairingUri}
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <button
                        type="button"
                        data-testid="mobile-pairing-copy-btn"
                        className={`ui-btn ui-btn-xs ${pairingUriCopied ? "ui-btn-selected" : "ui-btn-subtle"}`}
                        onClick={() => void onCopyPairingUri(pairingUri)}
                      >
                        {pairingUriCopied ? <Check size={12} /> : <Copy size={12} />}
                        <span>{pairingUriCopied ? "已复制" : "复制 URI"}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            );
          })()}

          {clientDevices.length === 0 ? (
            <div
              data-testid="mobile-devices-empty"
              style={{
                fontSize: 12,
                color: "var(--text-muted)",
                padding: "10px 12px",
                borderRadius: "var(--radius-sm)",
                border: "1px dashed var(--border-hairline)",
              }}
            >
              暂未配对任何移动端设备。点击「配对移动端设备」生成配对二维码。
            </div>
          ) : (
            <div
              data-testid="mobile-devices-list"
              style={{ display: "flex", flexDirection: "column", gap: 6 }}
            >
              {clientDevices.map((dev) => {
                const scopes = normalizePeerScopes(dev.scopes);
                const hasAdmin = scopes.includes("admin");
                const isBusy =
                  deviceRevokingId === dev.deviceId || deviceUpdatingAdminId === dev.deviceId;
                return (
                  <div
                    key={dev.deviceId}
                    data-testid={`mobile-device-row-${dev.deviceId}`}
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
                        <strong>{dev.label}</strong>
                        <span className="ui-badge mono">{dev.platform}</span>
                        <span
                          data-testid={`mobile-device-status-${dev.deviceId}`}
                          data-status={dev.status}
                          className={`ui-badge mono ${dev.status === "active" ? "ui-badge-ok" : ""}`}
                        >
                          {dev.status === "active" ? "活跃" : "已吊销"}
                        </span>
                        <span
                          data-testid={`device-scopes-${dev.deviceId}`}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}
                        >
                          {scopes.map((scope) => (
                            <span key={scope} className={getScopeBadgeClass(scope)}>
                              {scope}
                            </span>
                          ))}
                        </span>
                        <code className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {dev.deviceId}
                        </code>
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        最近活跃：
                        {dev.lastSeenAt
                          ? new Date(dev.lastSeenAt).toLocaleString()
                          : "从未上线"}
                      </div>
                    </div>
                    {dev.status === "active" && (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <button
                          type="button"
                          data-testid={`device-toggle-admin-${dev.deviceId}`}
                          className="ui-btn ui-btn-subtle ui-btn-xs"
                          disabled={isBusy}
                          onClick={() => void onToggleClientDeviceAdmin(dev)}
                        >
                          {deviceUpdatingAdminId === dev.deviceId ? (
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
                          data-testid={`revoke-device-btn-${dev.deviceId}`}
                          className="ui-btn ui-btn-subtle ui-btn-xs"
                          disabled={isBusy}
                          onClick={() => void onRevokeClientDevice(dev)}
                        >
                          {deviceRevokingId === dev.deviceId ? (
                            <Loader2 size={12} className="nous-spin" />
                          ) : (
                            <Trash2 size={12} />
                          )}
                          <span>吊销</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Hub Maintenance & Live Drain Mode Deck */}
        <HubMaintenancePanel hubUrl={hubUrl} onOpenSession={onOpenSession} />

        {/* Cross-Hub Federation Observability Dashboard */}
        <FederationDashboardPanel
          hubUrl={hubUrl}
          onOpenSession={onOpenSession}
          variant="settings"
        />
      </div>
    </div>
  );
}
