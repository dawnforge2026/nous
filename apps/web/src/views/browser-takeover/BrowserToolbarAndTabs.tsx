import type { ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  ExternalLink,
  Globe,
  Loader2,
  Monitor,
  PanelLeft,
  Plus,
  RotateCw,
  User,
  X,
} from "lucide-react";
import {
  formatNodeDisplay,
  type BrowserLaunchMode,
  type BrowserStreamMode,
  type BrowserTabInfo,
  type NodeSummary,
} from "../../lib/api.js";
import { getBrowserLaunchModeMeta } from "../../lib/browser-takeover-ux.js";
import { formatTabTitle } from "./helpers.js";

export interface BrowserTopbarProps {
  dragProps: Record<string, unknown>;
  topBarLeftInset: number;
  openTakeoverCount: number;
  onToggleRail: () => void;
  nodes: NodeSummary[];
  nodeId: string;
  onSelectNode: (nextNodeId: string) => void;
  streaming: boolean;
  connecting: boolean;
  streamMode: BrowserStreamMode;
  fps: number;
  latencyMs: number;
  resolution: { w: number; h: number };
  profileId: string;
}

export function BrowserTopbar({
  dragProps,
  topBarLeftInset,
  openTakeoverCount,
  onToggleRail,
  nodes,
  nodeId,
  onSelectNode,
  streaming,
  connecting,
  streamMode,
  fps,
  latencyMs,
  resolution,
  profileId,
}: BrowserTopbarProps) {
  return (
    <>
      <header
        className="nous-topbar"
        {...dragProps}
        style={{
          padding: `0 14px 0 ${Math.max(14, topBarLeftInset)}px`,
          background: "var(--bg-canvas)",
          flexWrap: "nowrap",
        }}
      >
        <div {...dragProps} className="nous-topbar-title-block" style={{ gap: 8 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs browser-rail-toggle-btn"
            onClick={onToggleRail}
            aria-label="展开或收起档案与待接管列表"
          >
            <PanelLeft size={15} />
            {openTakeoverCount > 0 && (
              <span className="ui-badge ui-badge-warn" style={{ padding: "0 5px" }}>
                {openTakeoverCount}
              </span>
            )}
          </button>
          <Globe size={17} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <h1
            {...dragProps}
            className="nous-topbar-title"
            style={{ fontSize: "var(--font-size-md)", fontWeight: 650 }}
          >
            浏览器接管
          </h1>
          <select
            id="browser-node-select"
            className="ui-select"
            aria-label="选择远端节点"
            style={{
              height: 28,
              minWidth: 160,
              maxWidth: 260,
              width: "auto",
              fontSize: 12,
              padding: "0 26px 0 8px",
            }}
            value={nodeId}
            onChange={(e) => onSelectNode(e.target.value)}
          >
            {nodes.map((n) => (
              <option key={n.id} value={n.id}>
                {formatNodeDisplay(n)}
                {n.status !== "online" ? " · 离线" : n.capabilities?.agentBrowser ? "" : " · 未就绪"}
              </option>
            ))}
          </select>
          <div {...dragProps} className="nous-topbar-drag-spacer" />
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <span
            className={`ui-badge ${
              streaming
                ? streamMode === "spectate"
                  ? "ui-badge-accent"
                  : "ui-badge-ok"
                : ""
            } nous-topbar-secondary-badge`}
          >
            {streaming
              ? `${streamMode === "spectate" ? "旁观" : "交互"} · ${fps} FPS · ${latencyMs}ms`
              : connecting
                ? "连接中..."
                : "未连接"}
          </span>
          {streaming && (
            <span
              className="mono nous-topbar-secondary-badge"
              style={{ fontSize: 11.5, color: "var(--text-muted)" }}
            >
              {resolution.w}×{resolution.h}
            </span>
          )}
        </div>
      </header>

      <div className="nous-mobile-meta-strip">
        <span className={`ui-badge ${streaming ? "ui-badge-ok" : ""}`}>
          {streaming
            ? `${streamMode === "spectate" ? "旁观" : "交互"} · ${fps} FPS · ${latencyMs}ms`
            : connecting
              ? "连接中..."
              : "未连接"}
        </span>
        {streaming && (
          <span className="ui-badge mono">
            {resolution.w}×{resolution.h}
          </span>
        )}
        <span className="ui-badge mono">{profileId}</span>
      </div>
    </>
  );
}

export interface BrowserChromeToolbarProps {
  profileId: string;
  tabs: BrowserTabInfo[];
  tabsBusy: boolean;
  nodeOnline: boolean;
  browserCapable: boolean;
  streaming: boolean;
  streamMode: BrowserStreamMode;
  navBusy: boolean;
  urlInput: string;
  currentUrl: string;
  urlError: string | null;
  onFocusTab: (tab: BrowserTabInfo) => Promise<void>;
  onCloseTab: (e: React.MouseEvent, tab: BrowserTabInfo) => Promise<void>;
  onNewTab: () => Promise<void>;
  onNavigateAction: (action: "back" | "forward" | "reload") => Promise<void>;
  onUrlSubmit: (e: React.FormEvent) => Promise<void>;
  onUrlFocus: () => void;
  onUrlBlur: () => void;
  onUrlChange: (value: string) => void;
  onUrlEscape: () => void;
  launchMode?: BrowserLaunchMode | null;
  hasGraphicalDesktop?: boolean;
  modeActionBusy?: "focus" | "escalate" | null;
  onFocusWindow?: () => Promise<void>;
  onEscalateHeaded?: () => Promise<void>;
  connectionControls: ReactNode;
}

export function BrowserChromeToolbar({
  profileId,
  tabs,
  tabsBusy,
  nodeOnline,
  browserCapable,
  streaming,
  streamMode,
  navBusy,
  urlInput,
  urlError,
  onFocusTab,
  onCloseTab,
  onNewTab,
  onNavigateAction,
  onUrlSubmit,
  onUrlFocus,
  onUrlBlur,
  onUrlChange,
  onUrlEscape,
  launchMode,
  hasGraphicalDesktop,
  modeActionBusy = null,
  onFocusWindow,
  onEscalateHeaded,
  connectionControls,
}: BrowserChromeToolbarProps) {
  const effectiveLaunchMode: BrowserLaunchMode = launchMode ?? "headless";
  const launchModeMeta = getBrowserLaunchModeMeta(effectiveLaunchMode)!;
  const isNativeWindowMode =
    effectiveLaunchMode === "headed" || effectiveLaunchMode === "attach";
  return (
    <>
      {/* Tab Strip */}
      <div className="browser-tab-strip" role="tablist" aria-label="远端浏览器标签页">
        {tabs.length === 0 ? (
          <span style={{ fontSize: 11.5, color: "var(--text-muted)", padding: "0 6px" }}>
            档案 <span className="mono">{profileId}</span> 暂无打开的标签页
          </span>
        ) : (
          tabs.map((tab) => {
            const isBot = tab.owner === "bot";
            return (
              <div
                key={tab.tabId}
                role="tab"
                aria-selected={tab.active}
                tabIndex={0}
                className="browser-tab-pill"
                data-active={tab.active}
                onClick={() => void onFocusTab(tab)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void onFocusTab(tab);
                  }
                }}
                title={tab.url || tab.title || tab.tabId}
              >
                <span
                  className={`ui-badge ${isBot ? "ui-badge-accent" : ""}`}
                  style={{ padding: "0 4px", height: 16, fontSize: 10, flexShrink: 0 }}
                >
                  {isBot ? <Bot size={9} /> : <User size={9} />}
                  <span>{isBot ? "Bot" : "人工"}</span>
                </span>
                {tab.paused && (
                  <span
                    className="ui-badge ui-badge-warn"
                    style={{ padding: "0 4px", height: 16, fontSize: 10, flexShrink: 0 }}
                  >
                    暂停
                  </span>
                )}
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  {formatTabTitle(tab)}
                </span>
                <button
                  type="button"
                  aria-label={`关闭标签页 ${formatTabTitle(tab)}`}
                  onClick={(e) => void onCloseTab(e, tab)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    padding: 2,
                    display: "inline-flex",
                    borderRadius: 4,
                    flexShrink: 0,
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })
        )}
        <button
          id="browser-new-tab-btn"
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ width: 24, height: 24, padding: 0, flexShrink: 0 }}
          disabled={!nodeOnline || !browserCapable || tabsBusy}
          onClick={() => void onNewTab()}
          title="新建标签页"
          aria-label="新建标签页"
        >
          <Plus size={13} />
        </button>
      </div>

      {/* Navigation Bar */}
      <form className="browser-nav-bar" onSubmit={(e) => void onUrlSubmit(e)}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ width: 26, height: 26, padding: 0 }}
            disabled={!streaming || streamMode === "spectate" || navBusy}
            onClick={() => void onNavigateAction("back")}
            title="后退"
            aria-label="后退"
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ width: 26, height: 26, padding: 0 }}
            disabled={!streaming || streamMode === "spectate" || navBusy}
            onClick={() => void onNavigateAction("forward")}
            title="前进"
            aria-label="前进"
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{ width: 26, height: 26, padding: 0 }}
            disabled={!streaming || streamMode === "spectate" || navBusy}
            onClick={() => void onNavigateAction("reload")}
            title="刷新页面"
            aria-label="刷新页面"
          >
            <RotateCw size={13} className={navBusy ? "nous-spin" : undefined} />
          </button>
        </div>

        <input
          id="browser-url-input"
          className="ui-input mono"
          style={{
            flex: 1,
            minWidth: 160,
            height: 28,
            fontSize: 12,
            borderColor: urlError ? "var(--status-danger)" : undefined,
          }}
          placeholder="输入目标网址 (https://...)"
          value={urlInput}
          readOnly={streaming && streamMode === "spectate"}
          onFocus={onUrlFocus}
          onBlur={onUrlBlur}
          onChange={(e) => onUrlChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.currentTarget.blur();
              onUrlEscape();
            }
          }}
        />

        <span
          data-testid="browser-launch-mode-badge"
          data-launch-mode={effectiveLaunchMode}
          className={`ui-badge ${launchModeMeta.badgeClass}`.trim()}
          style={{ flexShrink: 0 }}
          title={`当前浏览器运行模式：${launchModeMeta.label}`}
        >
          {launchModeMeta.label}
        </span>

        {isNativeWindowMode ? (
          <button
            type="button"
            data-testid="browser-toolbar-focus-window"
            className="ui-btn ui-btn-subtle ui-btn-sm"
            style={{ flexShrink: 0 }}
            disabled={!nodeOnline || !browserCapable || !profileId.trim() || modeActionBusy !== null}
            onClick={() => void onFocusWindow?.()}
            title="将本机或远端真实浏览器窗口置前"
          >
            {modeActionBusy === "focus" ? (
              <Loader2 size={12} className="nous-spin" />
            ) : (
              <ExternalLink size={12} />
            )}
            <span>置前真窗口</span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="browser-toolbar-escalate-headed"
            className="ui-btn ui-btn-subtle ui-btn-sm"
            style={{ flexShrink: 0 }}
            disabled={
              !nodeOnline ||
              !browserCapable ||
              !profileId.trim() ||
              modeActionBusy !== null ||
              hasGraphicalDesktop === false
            }
            onClick={() => void onEscalateHeaded?.()}
            title={
              hasGraphicalDesktop === false
                ? "当前节点无图形桌面环境，无法切换有头模式"
                : "将当前浏览器档案升级为有头真窗口并置前显示"
            }
          >
            {modeActionBusy === "escalate" ? (
              <Loader2 size={12} className="nous-spin" />
            ) : (
              <Monitor size={12} />
            )}
            <span>切有头模式</span>
          </button>
        )}

        {connectionControls}
      </form>

      {urlError && (
        <div
          style={{
            padding: "4px 10px",
            fontSize: 11.5,
            color: "var(--status-danger)",
            background: "var(--status-danger-bg)",
            borderBottom: "1px solid var(--border-hairline)",
          }}
        >
          {urlError}
        </div>
      )}
    </>
  );
}
