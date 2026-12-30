import { ChevronDown, Copy, Loader2, RefreshCw } from "lucide-react";
import type { BotSummary, NodeSummary } from "../../lib/api.js";
import { ImChannelsConsoleCard } from "../../components/ImChannelsConsoleCard.js";
import { MacOsCuaPermissionPanel } from "../../components/MacOsCuaPermissionPanel.js";

export interface ChannelsSettingsSectionProps {
  hubUrl: string;
  bots: BotSummary[];
  onOpenSession?: (sessionId: string) => void;
}

export function ChannelsSettingsSection({
  hubUrl,
  bots,
  onOpenSession,
}: ChannelsSettingsSectionProps) {
  return (
    <div className="v2-settings-content" data-testid="settings-section-channels">
      <div className="v2-settings-stack">
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>通道桥接 (IM Channels)</h2>
          <p className="nous-studio-section-desc" style={{ margin: "4px 0 0" }}>
            管理飞书、Telegram、Webhook 等 IM 通道的实时连接状态、非主人安全策略与外部会话绑定。
          </p>
        </div>
        <ImChannelsConsoleCard
          hubUrl={hubUrl}
          bots={bots}
          onOpenSession={onOpenSession}
        />
      </div>
    </div>
  );
}

export interface NodesSettingsSectionProps {
  hubUrl: string;
  nodes: NodeSummary[];
  macNodes: NodeSummary[];
  onlineNodeCount: number;
  runningOnMac: boolean;
  diagnosticsBusy: boolean;
  onRefreshNodes?: () => void;
  onCopyDesktopDiagnostics: () => void | Promise<void>;
}

export function NodesSettingsSection({
  hubUrl,
  nodes,
  macNodes,
  onlineNodeCount,
  runningOnMac,
  diagnosticsBusy,
  onRefreshNodes,
  onCopyDesktopDiagnostics,
}: NodesSettingsSectionProps) {
  return (
    <div className="v2-settings-content" data-testid="settings-section-nodes">
      <div className="v2-settings-stack">
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>节点与桌面权限</h2>
          <p className="nous-studio-section-desc" style={{ margin: "4px 0 0" }}>
            查看跨平台节点连接状态及桌面自动化 (Desktop CUA) 系统授权指引。
          </p>
        </div>

        <section className="v2-settings-card nous-studio-card">
          <div className="v2-settings-row">
            <div>
              <div className="v2-settings-row-title">已接入执行节点概览</div>
              <div className="v2-settings-row-desc">
                当前共有 {nodes.length} 台节点注册，其中 {onlineNodeCount} 台在线。
              </div>
            </div>
            {onRefreshNodes && (
              <button type="button" className="ui-btn ui-btn-subtle ui-btn-xs" onClick={onRefreshNodes}>
                <RefreshCw size={12} />
                <span>刷新节点</span>
              </button>
            )}
          </div>

          {/* Redacted Desktop Diagnostics Export (secret-free JSON snapshot) */}
          <div className="v2-settings-row" data-testid="settings-desktop-diagnostics-row">
            <div>
              <div className="v2-settings-row-title">桌面诊断快照（已脱敏）</div>
              <div className="v2-settings-row-desc">
                一键复制不含任何 Token、密钥或凭据路径的系统版本、热载前端与显示器诊断 JSON，便于排查问题。
              </div>
            </div>
            <button
              type="button"
              data-testid="copy-desktop-diagnostics-btn"
              className="ui-btn ui-btn-subtle ui-btn-xs"
              disabled={diagnosticsBusy}
              onClick={() => void onCopyDesktopDiagnostics()}
            >
              {diagnosticsBusy ? <Loader2 size={12} className="nous-spin" /> : <Copy size={12} />}
              <span>复制桌面诊断快照</span>
            </button>
          </div>
        </section>

        {/* OS-aware macOS TCC Display: prominent ONLY on macOS; tucked into collapsible section on Linux/Windows/Web */}
        {runningOnMac ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {macNodes.length > 0 ? (
              macNodes.map((macNode) => (
                <MacOsCuaPermissionPanel
                  key={macNode.id}
                  hubUrl={hubUrl}
                  node={macNode}
                  onRefreshNodes={onRefreshNodes}
                />
              ))
            ) : (
              <MacOsCuaPermissionPanel
                hubUrl={hubUrl}
                node={null}
                onRefreshNodes={onRefreshNodes}
              />
            )}
          </div>
        ) : macNodes.length > 0 ? (
          <details className="v2-settings-expandable" data-testid="settings-macos-nodes-accordion">
            <summary className="v2-settings-expandable-summary">
              <span>查看已接入 macOS 节点的桌面控制权限 ({macNodes.length} 台)</span>
              <ChevronDown size={14} color="var(--text-muted)" />
            </summary>
            <div className="v2-settings-expandable-body">
              {macNodes.map((macNode) => (
                <MacOsCuaPermissionPanel
                  key={macNode.id}
                  hubUrl={hubUrl}
                  node={macNode}
                  compact
                  onRefreshNodes={onRefreshNodes}
                />
              ))}
            </div>
          </details>
        ) : (
          <section className="v2-settings-card nous-studio-card">
            <div className="v2-settings-row-title">当前系统无需额外桌面 TCC 授权</div>
            <div className="v2-settings-row-desc">
              Linux / Windows 节点无需配置 macOS 辅助功能与屏幕录制权限；接入 macOS 节点后可在此按需展开查看授权状态。
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
