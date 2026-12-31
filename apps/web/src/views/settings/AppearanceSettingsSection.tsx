import {
  AlertTriangle,
  Keyboard,
  ListOrdered,
  Minus,
  Monitor,
  Moon,
  Plus,
  Power,
  RotateCcw,
  Sparkles,
  Sun,
  ZoomIn,
} from "lucide-react";
import type { NodeSummary, ResolvedTheme, ThemePreference } from "../../lib/api.js";
import type { ComposerSendShortcut } from "../../lib/ime.js";
import type { ComposerBusySendMode } from "../../components/conversation/useSessionQueue.js";
import {
  stepUiZoomFactor,
  UI_ZOOM_DEFAULT,
  UI_ZOOM_MAX,
  UI_ZOOM_MIN,
  UI_ZOOM_STEP,
  type GlobalShortcutStatus,
} from "../../lib/tauri-bridge.js";
import type { UiDensityPreference } from "../../hooks/useThemeAndViewport.js";
import { LinkAndPreviewPrefsCard } from "../../components/LinkAndPreviewPrefsCard.js";
import {
  formatGlobalShortcutLabel,
  SPOTLIGHT_SHORTCUT_PRESETS,
} from "./helpers.js";

export interface AppearanceSettingsSectionProps {
  themePreference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  sendShortcut: ComposerSendShortcut;
  busySendMode?: ComposerBusySendMode;
  shortcutLabels: {
    enterOptionLabel: string;
    modEnterOptionLabel: string;
  };
  uiDensity: UiDensityPreference;
  uiZoomFactor: number;
  runningOnMac: boolean;
  isDesktop: boolean;
  autostart: boolean | null;
  autostartBusy: boolean;
  globalShortcutStatus: GlobalShortcutStatus;
  globalShortcutBusy: boolean;
  recordingGlobalShortcut: boolean;
  nodes: NodeSummary[];
  onChangeThemePreference: (pref: ThemePreference) => void;
  onChangeSendShortcut: (next: ComposerSendShortcut) => void;
  onChangeBusySendMode?: (next: ComposerBusySendMode) => void;
  onChangeUiDensity: (next: UiDensityPreference) => void;
  onChangeUiZoom: (nextFactor: number) => void | Promise<void>;
  onToggleAutostart: () => void | Promise<void>;
  onApplyGlobalShortcut: (nextShortcut: string | null) => void | Promise<void>;
  onToggleRecordingGlobalShortcut: () => void;
  onPreviewSpotlightHud: () => void | Promise<void>;
}

export function AppearanceSettingsSection({
  themePreference,
  resolvedTheme,
  sendShortcut,
  busySendMode = "queue",
  shortcutLabels,
  uiDensity,
  uiZoomFactor,
  runningOnMac,
  isDesktop,
  autostart,
  autostartBusy,
  globalShortcutStatus,
  globalShortcutBusy,
  recordingGlobalShortcut,
  nodes,
  onChangeThemePreference,
  onChangeSendShortcut,
  onChangeBusySendMode,
  onChangeUiDensity,
  onChangeUiZoom,
  onToggleAutostart,
  onApplyGlobalShortcut,
  onToggleRecordingGlobalShortcut,
  onPreviewSpotlightHud,
}: AppearanceSettingsSectionProps) {
  return (
    <div className="v2-settings-content" data-testid="settings-section-appearance">
      <div className="v2-settings-stack">
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 650 }}>外观与交互</h2>
          <p className="nous-studio-section-desc" style={{ margin: "4px 0 0" }}>
            自定义主题外观、对话发送快捷键与信息密度偏好。
          </p>
        </div>

        <section className="v2-settings-card nous-studio-card">
          {/* Theme Selector */}
          <div className="v2-settings-row">
            <div>
              <div className="v2-settings-row-title">界面外观主题</div>
              <div className="v2-settings-row-desc">
                支持浅色、深色或自动跟随操作系统外观（当前生效：{resolvedTheme === "dark" ? "深色" : "浅色"}）。
              </div>
            </div>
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

          {/* Composer Send Shortcut Preference */}
          <div className="v2-settings-row" data-testid="settings-send-shortcut-row">
            <div style={{ flex: "1 1 240px" }}>
              <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Keyboard size={14} color="var(--accent-primary)" />
                <span>对话发送快捷键</span>
              </div>
              <div className="v2-settings-row-desc">
                切换输入框发送与换行手势，实时同步至对话输入栏（已内置中文输入法选词保护）。
              </div>
            </div>
            <div className="nous-segmented" role="radiogroup" aria-label="对话发送快捷键">
              <button
                type="button"
                role="radio"
                data-testid="settings-shortcut-enter"
                aria-checked={sendShortcut === "enter"}
                className="nous-segmented-item"
                data-active={sendShortcut === "enter"}
                onClick={() => onChangeSendShortcut("enter")}
              >
                {shortcutLabels.enterOptionLabel}
              </button>
              <button
                type="button"
                role="radio"
                data-testid="settings-shortcut-mod-enter"
                aria-checked={sendShortcut === "mod_enter"}
                className="nous-segmented-item"
                data-active={sendShortcut === "mod_enter"}
                onClick={() => onChangeSendShortcut("mod_enter")}
              >
                {shortcutLabels.modEnterOptionLabel}
              </button>
            </div>
          </div>

          {/* Default Busy-Send Mode Preference (Queue vs Steer while running) */}
          <div className="v2-settings-row" data-testid="settings-busy-send-mode-row">
            <div style={{ flex: "1 1 240px" }}>
              <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <ListOrdered size={14} color="var(--accent-primary)" />
                <span>运行中默认发送行为</span>
              </div>
              <div className="v2-settings-row-desc">
                Agent 执行中按下默认发送键时的行为；仍可随时用{" "}
                <code className="mono">{sendShortcut === "enter" ? `${runningOnMac ? "⌘" : "Ctrl"}+Enter` : "Alt+Enter"}</code>{" "}
                临时触发另一动作，按 <code className="mono">Esc</code> 停止。
              </div>
            </div>
            <div className="nous-segmented" role="radiogroup" aria-label="运行中默认发送行为">
              <button
                type="button"
                role="radio"
                data-testid="settings-busy-mode-queue"
                aria-checked={busySendMode === "queue"}
                className="nous-segmented-item"
                data-active={busySendMode === "queue"}
                onClick={() => onChangeBusySendMode?.("queue")}
              >
                加入队列（推荐）
              </button>
              <button
                type="button"
                role="radio"
                data-testid="settings-busy-mode-steer"
                aria-checked={busySendMode === "steer"}
                className="nous-segmented-item"
                data-active={busySendMode === "steer"}
                onClick={() => onChangeBusySendMode?.("steer")}
              >
                立即插话
              </button>
            </div>
          </div>

          {/* UI Density Preference */}
          <div className="v2-settings-row" data-testid="settings-density-row">
            <div>
              <div className="v2-settings-row-title">界面信息密度</div>
              <div className="v2-settings-row-desc">
                选择适合当前屏幕尺寸的卡片留白与列表间距。
              </div>
            </div>
            <div className="nous-segmented" role="radiogroup" aria-label="界面信息密度">
              <button
                type="button"
                role="radio"
                data-testid="settings-density-comfortable"
                aria-checked={uiDensity === "comfortable"}
                className="nous-segmented-item"
                data-active={uiDensity === "comfortable"}
                onClick={() => onChangeUiDensity("comfortable")}
              >
                舒适
              </button>
              <button
                type="button"
                role="radio"
                data-testid="settings-density-compact"
                aria-checked={uiDensity === "compact"}
                className="nous-segmented-item"
                data-active={uiDensity === "compact"}
                onClick={() => onChangeUiDensity("compact")}
              >
                紧凑
              </button>
            </div>
          </div>

          {/* UI Zoom Control (0.75..=1.75, Cmd/Ctrl + = / - / 0) */}
          <div className="v2-settings-row" data-testid="settings-zoom-row">
            <div>
              <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <ZoomIn size={14} color="var(--accent-primary)" />
                <span>界面缩放比例</span>
              </div>
              <div className="v2-settings-row-desc">
                支持 75% – 175% 缩放（快捷键 <code className="mono">{runningOnMac ? "⌘" : "Ctrl"}+=</code> / <code className="mono">-</code> / <code className="mono">0</code>），自动持久化保存。
              </div>
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                data-testid="settings-zoom-out-btn"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                aria-label="缩小界面"
                disabled={uiZoomFactor <= UI_ZOOM_MIN + 0.001}
                onClick={() => void onChangeUiZoom(stepUiZoomFactor(uiZoomFactor, -UI_ZOOM_STEP))}
              >
                <Minus size={12} />
              </button>
              <span
                data-testid="settings-zoom-value"
                className="ui-badge mono"
                style={{ minWidth: 52, justifyContent: "center" }}
              >
                {Math.round(uiZoomFactor * 100)}%
              </span>
              <button
                type="button"
                data-testid="settings-zoom-in-btn"
                className="ui-btn ui-btn-subtle ui-btn-xs"
                aria-label="放大界面"
                disabled={uiZoomFactor >= UI_ZOOM_MAX - 0.001}
                onClick={() => void onChangeUiZoom(stepUiZoomFactor(uiZoomFactor, UI_ZOOM_STEP))}
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                data-testid="settings-zoom-reset-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                disabled={Math.abs(uiZoomFactor - UI_ZOOM_DEFAULT) < 0.001}
                onClick={() => void onChangeUiZoom(UI_ZOOM_DEFAULT)}
              >
                <RotateCcw size={11} />
                <span>重置</span>
              </button>
            </div>
          </div>

          {/* Desktop Autostart */}
          {isDesktop && (
            <div className="v2-settings-row">
              <div>
                <div className="v2-settings-row-title" style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Power size={14} color="var(--accent-primary)" />
                  <span>开机自动启动 Nous 桌面端</span>
                </div>
                <div className="v2-settings-row-desc">
                  登录操作系统后在后台静默就绪，随时接收 L2 审批通知与快速唤出。
                </div>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 9 }}>
                <span style={{ fontSize: 12, color: "var(--text-muted)", minWidth: 44, textAlign: "right" }}>
                  {autostart === null ? "检测中..." : autostart ? "已开启" : "已关闭"}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(autostart)}
                  aria-label="开机自动启动 Nous 桌面端"
                  className="v2-settings-toggle"
                  disabled={autostart === null || autostartBusy}
                  onClick={() => void onToggleAutostart()}
                >
                  <span aria-hidden="true" className="v2-settings-toggle-knob" />
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Global Spotlight Quick-Dispatch HUD Card */}
        <section className="v2-settings-card nous-studio-card" data-testid="settings-spotlight-card">
          <div className="v2-settings-row">
            <div style={{ flex: "1 1 260px" }}>
              <div
                className="v2-settings-row-title"
                style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
              >
                <Sparkles size={14} color="var(--accent-primary)" />
                <span>全局快捷派单 (Spotlight HUD)</span>
                <span
                  data-testid="settings-spotlight-status-badge"
                  className={`ui-badge ${
                    globalShortcutStatus.error
                      ? "ui-badge-danger"
                      : globalShortcutStatus.active
                        ? "ui-badge-ok"
                        : ""
                  }`}
                  style={{ fontSize: 11 }}
                >
                  {globalShortcutStatus.error
                    ? "快捷键冲突"
                    : globalShortcutStatus.active && globalShortcutStatus.shortcut
                      ? `已激活 · ${formatGlobalShortcutLabel(globalShortcutStatus.shortcut)}`
                      : globalShortcutStatus.shortcut
                        ? formatGlobalShortcutLabel(globalShortcutStatus.shortcut)
                        : "未启用"}
                </span>
              </div>
              <div className="v2-settings-row-desc">
                在任意桌面应用中一键唤出悬浮输入栏，支持 @bot 极速派单、/template 模板与 Soft L2 一键放行（高危 Hard L2 仍需主窗口审查）。
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                data-testid="settings-spotlight-preview-btn"
                className="ui-btn ui-btn-subtle ui-btn-sm"
                onClick={() => void onPreviewSpotlightHud()}
              >
                <Sparkles size={13} />
                <span>{isDesktop ? "唤出测试" : "预览 Spotlight HUD"}</span>
              </button>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div className="nous-segmented" role="radiogroup" aria-label="全局 Spotlight 快捷键">
              {SPOTLIGHT_SHORTCUT_PRESETS.map((preset) => {
                const selected = globalShortcutStatus.shortcut === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-active={selected}
                    data-testid={`settings-spotlight-preset-${preset}`}
                    className="nous-segmented-item"
                    disabled={globalShortcutBusy}
                    onClick={() => void onApplyGlobalShortcut(preset)}
                  >
                    {formatGlobalShortcutLabel(preset)}
                  </button>
                );
              })}
              <button
                type="button"
                role="radio"
                aria-checked={!globalShortcutStatus.shortcut}
                data-active={!globalShortcutStatus.shortcut}
                data-testid="settings-spotlight-disable-btn"
                className="nous-segmented-item"
                disabled={globalShortcutBusy}
                onClick={() => void onApplyGlobalShortcut(null)}
              >
                禁用
              </button>
            </div>

            <button
              type="button"
              data-testid="settings-spotlight-record-btn"
              className={`ui-btn ui-btn-sm ${recordingGlobalShortcut ? "ui-btn-selected" : "ui-btn-subtle"}`}
              aria-pressed={recordingGlobalShortcut}
              disabled={globalShortcutBusy}
              onClick={onToggleRecordingGlobalShortcut}
            >
              <Keyboard size={13} />
              <span>{recordingGlobalShortcut ? "请按下组合键… (Esc 取消)" : "录制自定义快捷键"}</span>
            </button>
          </div>

          {globalShortcutStatus.error && (
            <div
              data-testid="settings-spotlight-conflict"
              role="alert"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "8px 12px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--status-danger)",
                background: "var(--status-danger-bg)",
                color: "var(--status-danger)",
                fontSize: 12.5,
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0 }} />
              <span>{globalShortcutStatus.error}</span>
            </div>
          )}

          {!isDesktop && (
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              当前为浏览器模式；系统级全局热键仅在 Nous 桌面客户端生效，你仍可点击「预览 Spotlight HUD」直接体验界面。
            </div>
          )}
        </section>

        {/* Link Opening Policy & Per-Node VS Code Remote-SSH Host Aliases */}
        <LinkAndPreviewPrefsCard nodes={nodes} />
      </div>
    </div>
  );
}
