import * as Popover from "@radix-ui/react-popover";
import { Bookmark, Check, ChevronDown, Loader2, LogOut, Settings, Wifi } from "lucide-react";
import type { SavedHubBookmark } from "../../lib/api.js";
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
  localProfiles,
  savedHubs,
  onConnectLocalProfile,
  onConnectSavedHub,
  onOpenSettings,
  onDisconnect,
}: HubSwitcherPopoverProps) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="ui-btn ui-btn-ghost"
          style={{
            height: 30,
            padding: "0 6px",
            gap: 6,
            minWidth: 0,
            color: "var(--text-primary)",
          }}
          title={`当前 Hub：${hubUrl}（点击切换环境）`}
        >
          <NousBrandMark size={20} title="Nous" />
          <span
            style={{
              fontWeight: 650,
              fontSize: 13.5,
              letterSpacing: "-0.02em",
              flexShrink: 0,
            }}
          >
            Nous
          </span>
          <span
            className="ui-badge mono"
            style={{
              fontSize: 10.5,
              flexShrink: 0,
              maxWidth: 74,
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {activeProfile}
          </span>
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
          style={{ width: 276, padding: 8, display: "flex", flexDirection: "column", gap: 8 }}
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
              }}
            >
              <span>当前连接的 Hub</span>
              {hubNetworkKind === "private_lan" && (
                <span className="ui-badge" style={{ fontSize: 10 }}>
                  <Wifi size={10} style={{ color: "var(--accent-teal)" }} /> 局域网直连
                </span>
              )}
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
                const isCurrent = bm.hubUrl === hubUrl;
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
