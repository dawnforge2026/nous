import * as Popover from "@radix-ui/react-popover";
import { Bookmark, Check, ChevronDown, Loader2, LogOut, Radio, RefreshCw, Settings, Wifi } from "lucide-react";
import type { SavedHubBookmark } from "../../lib/api.js";
import {
  bookmarkMatchesHubUrl,
  isDualEndpointBookmark,
  type HubTransportKind,
} from "../../lib/hub-endpoint-resolver.js";
import type { HubNetworkKind } from "../../lib/platform.js";
import { isTauriDesktop, type LocalProfileSummary } from "../../lib/tauri-bridge.js";
import { NousBrandMark } from "../NousBrandMark.js";

export interface HubSwitcherPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  activeProfile: string;
  switchingHub: boolean;
  hubNetworkKind: HubNetworkKind;
  hubTransport?: HubTransportKind | null;
  reprobingLan?: boolean;
  canReprobeLan?: boolean;
  onReprobeLan?: () => Promise<unknown> | void;
  localProfiles: LocalProfileSummary[];
  savedHubs: SavedHubBookmark[];
  onConnectLocalProfile: (profile: LocalProfileSummary) => Promise<void>;
  onConnectSavedHub: (bookmark: SavedHubBookmark) => Promise<void>;
  onOpenSettings: () => void;
  onDisconnect: () => Promise<void>;
}

export function HubSwitcherPopover({
  open,
  onOpenChange,
  hubUrl,
  activeProfile,
  switchingHub,
  hubNetworkKind,
  hubTransport = null,
  reprobingLan = false,
  canReprobeLan = false,
  onReprobeLan,
  localProfiles,
  savedHubs,
  onConnectLocalProfile,
  onConnectSavedHub,
  onOpenSettings,
  onDisconnect,
}: HubSwitcherPopoverProps) {
  const transportLabel = hubTransport === "lan" ? "LAN" : hubTransport === "relay" ? "Relay" : null;
  const transportBadgeStyle =
    hubTransport === "lan"
      ? {
          fontSize: 10,
          fontWeight: 600,
          padding: "1px 5px",
          borderRadius: 999,
          background: "color-mix(in srgb, var(--status-ok, #16a34a) 14%, transparent)",
          color: "var(--status-ok, #16a34a)",
          border: "1px solid color-mix(in srgb, var(--status-ok, #16a34a) 28%, transparent)",
          lineHeight: 1.3,
          flexShrink: 0,
        }
      : {
          fontSize: 10,
          fontWeight: 600,
          padding: "1px 5px",
          borderRadius: 999,
          background: "color-mix(in srgb, var(--status-warn, #d97706) 14%, transparent)",
          color: "var(--status-warn, #d97706)",
          border: "1px solid color-mix(in srgb, var(--status-warn, #d97706) 28%, transparent)",
          lineHeight: 1.3,
          flexShrink: 0,
        };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="hub-switcher-trigger"
          className="ui-btn ui-btn-ghost nous-brand-switcher-trigger"
          title={`当前 Hub：${hubUrl}${transportLabel ? ` (${transportLabel})` : ""}（点击切换环境）`}
        >
          <NousBrandMark size={20} title="Nous" />
          <span
            style={{
              fontWeight: 650,
              fontSize: 13.5,
              lineHeight: 1,
              letterSpacing: "-0.02em",
              flexShrink: 0,
            }}
          >
            Nous
          </span>
          <span
            data-testid="hub-profile-pill"
            className="nous-brand-profile-pill mono"
          >
            {activeProfile}
          </span>
          {transportLabel && (
            <span
              data-testid="hub-transport-badge"
              data-transport={hubTransport ?? undefined}
              className="mono"
              style={transportBadgeStyle}
              title={
                hubTransport === "lan"
                  ? "局域网直连传输 (LAN Direct)"
                  : "端到端加密中继传输 (E2EE Relay)"
              }
            >
              {transportLabel}
            </span>
          )}
          {switchingHub ? (
            <Loader2
              size={12}
              className="nous-spin"
              style={{ color: "var(--accent-primary)", flexShrink: 0 }}
              aria-label="正在切换 Hub"
            />
          ) : (
            <ChevronDown size={12} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          )}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="radix-menu nous-popover"
          sideOffset={6}
          align="start"
          style={{ width: 288, padding: 8, display: "flex", flexDirection: "column", gap: 8 }}
        >
          <div style={{ padding: "4px 6px 6px", borderBottom: "1px solid var(--border-hairline)" }}>
            <div
              style={{
                fontSize: "var(--font-size-xs)",
                fontWeight: 600,
                color: "var(--text-secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <span>当前连接的 Hub</span>
              {transportLabel ? (
                <span
                  data-testid="hub-popover-transport-badge"
                  data-transport={hubTransport ?? undefined}
                  className="ui-badge mono"
                  style={{
                    fontSize: 10,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    color:
                      hubTransport === "lan"
                        ? "var(--status-ok, #16a34a)"
                        : "var(--status-warn, #d97706)",
                  }}
                >
                  {hubTransport === "lan" ? <Wifi size={10} /> : <Radio size={10} />}
                  {hubTransport === "lan" ? "LAN 直连" : "Relay 中继"}
                </span>
              ) : hubNetworkKind === "private_lan" ? (
                <span className="ui-badge" style={{ fontSize: 10 }}>
                  <Wifi size={10} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                </span>
              ) : null}
            </div>
            <div
              className="mono"
              style={{
                fontSize: "var(--font-size-xs)",
                color: "var(--text-muted)",
                marginTop: 2,
                wordBreak: "break-all",
              }}
            >
              {hubUrl}
            </div>
            {hubTransport === "relay" && canReprobeLan && onReprobeLan && (
              <button
                type="button"
                data-testid="reprobe-lan-btn"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                disabled={reprobingLan}
                style={{ marginTop: 6, width: "100%", justifyContent: "center", gap: 5 }}
                onClick={() => void onReprobeLan()}
              >
                <RefreshCw size={11} className={reprobingLan ? "nous-spin" : undefined} />
                <span>{reprobingLan ? "正在探测局域网..." : "重新探测 LAN"}</span>
              </button>
            )}
          </div>

          {isTauriDesktop() && localProfiles.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <div
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  padding: "0 6px",
                }}
              >
                本机 Profile
              </div>
              {localProfiles.map((prof) => {
                const isCurrent = prof.profile === activeProfile && prof.hubUrl === hubUrl;
                return (
                  <button
                    key={prof.profile}
                    type="button"
                    className="radix-menu-item"
                    style={{
                      border: "none",
                      background: isCurrent ? "var(--bg-active)" : "transparent",
                      width: "100%",
                      textAlign: "left",
                    }}
                    onClick={() => void onConnectLocalProfile(prof)}
                  >
                    <span
                      style={{
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <strong>{prof.profile}</strong>{" "}
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {prof.hubUrl}
                      </span>
                    </span>
                    {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                  </button>
                );
              })}
            </div>
          )}

          {savedHubs.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <div
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  padding: "0 6px",
                }}
              >
                已保存 Hub 环境
              </div>
              {savedHubs.map((bm) => {
                const isCurrent = bookmarkMatchesHubUrl(bm, hubUrl);
                const dual = isDualEndpointBookmark(bm);
                return (
                  <button
                    key={bm.id}
                    type="button"
                    className="radix-menu-item"
                    style={{
                      border: "none",
                      background: isCurrent ? "var(--bg-active)" : "transparent",
                      width: "100%",
                      textAlign: "left",
                    }}
                    onClick={() => void onConnectSavedHub(bm)}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <Bookmark size={11} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {bm.name}
                      </span>
                      {dual && (
                        <span
                          className="mono"
                          style={{
                            fontSize: 9.5,
                            color: "var(--text-muted)",
                            padding: "0 4px",
                            borderRadius: 4,
                            border: "1px solid var(--border-hairline)",
                            flexShrink: 0,
                          }}
                        >
                          LAN/Relay
                        </span>
                      )}
                    </span>
                    {isCurrent && <Check size={12} color="var(--accent-primary)" />}
                  </button>
                );
              })}
            </div>
          )}

          <div
            style={{
              borderTop: "1px solid var(--border-hairline)",
              paddingTop: 6,
              display: "flex",
              flexDirection: "column",
              gap: 2,
            }}
          >
            <button
              type="button"
              className="radix-menu-item"
              style={{ border: "none", background: "transparent", width: "100%" }}
              onClick={() => {
                onOpenChange(false);
                onOpenSettings();
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Settings size={12} /> 管理 Hub 环境与设置
              </span>
            </button>
            <button
              type="button"
              className="radix-menu-item"
              style={{
                border: "none",
                background: "transparent",
                width: "100%",
                color: "var(--status-danger)",
              }}
              onClick={() => void onDisconnect()}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <LogOut size={12} /> 断开连接 / 切换账号
              </span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
