import {
  SESSION_PERMISSION_MODE_META,
  SESSION_PERMISSION_MODES,
  type BotSummary,
  type SessionPermissionMode,
} from "../../lib/api.js";
import { PERMISSION_MODE_HELP } from "./helpers.js";

export interface BotPermissionsGuardrailsSectionProps {
  bot: BotSummary;
  permissionMode: SessionPermissionMode;
  onPermissionModeChange: (next: SessionPermissionMode) => void;
  maxDelegationDepth: string;
  onMaxDelegationDepthChange: (next: string) => void;
  tokenBudgetPerRoot: string;
  onTokenBudgetPerRootChange: (next: string) => void;
  budgetPreview: { label: string; isError: boolean };
}

export function BotPermissionsGuardrailsSection({
  permissionMode,
  onPermissionModeChange,
  maxDelegationDepth,
  onMaxDelegationDepthChange,
  tokenBudgetPerRoot,
  onTokenBudgetPerRootChange,
  budgetPreview,
}: BotPermissionsGuardrailsSectionProps) {
  return (
    <section className="nous-studio-card">
      <div>
        <div className="nous-studio-section-title">权限模式与多 Bot 委派配额</div>
        <div className="nous-studio-section-desc">
          设置该 Bot 新建会话的默认权限模式、子任务委派深度与单根任务 Token 预算上限。
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
          gap: 14,
        }}
      >
        <div style={{ gridColumn: "1 / -1" }}>
          <label
            htmlFor="bot-permission-mode-select"
            className="nous-field-label-row"
            style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}
          >
            <span>默认会话权限模式</span>
            <span className="nous-field-tech-tag">permissionMode</span>
          </label>
          <select
            id="bot-permission-mode-select"
            data-testid="bot-permission-mode-select"
            className="ui-select"
            value={permissionMode}
            onChange={(e) => onPermissionModeChange(e.target.value as SessionPermissionMode)}
          >
            {SESSION_PERMISSION_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {SESSION_PERMISSION_MODE_META[mode].label}
                {mode === "full_access" ? "（默认）" : ""}
              </option>
            ))}
          </select>
          <div className="nous-field-hint" style={{ marginTop: 4 }}>
            {PERMISSION_MODE_HELP[permissionMode]}
          </div>
        </div>

        <div>
          <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
            <span>最大子任务委派层级</span>
            <span className="nous-field-tech-tag">maxDelegationDepth</span>
          </label>
          <input
            type="number"
            min={0}
            max={10}
            className="ui-input mono"
            value={maxDelegationDepth}
            onChange={(e) => onMaxDelegationDepthChange(e.target.value)}
          />
          <div className="nous-field-hint" style={{ marginTop: 4 }}>
            设为 <code className="mono">0</code> 表示纯执行 Bot，不允许再委派子 Bot。
          </div>
        </div>

        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginBottom: 4,
              flexWrap: "wrap",
            }}
          >
            <label
              htmlFor="bot-token-budget-input"
              className="nous-field-label-row"
              style={{ fontSize: 12, fontWeight: 600 }}
            >
              <span>单根任务 Token 预算上限</span>
              <span className="nous-field-tech-tag">tokenBudgetPerRoot</span>
            </label>
            <span
              className={`ui-badge mono ${budgetPreview.isError ? "ui-badge-danger" : "ui-badge-accent"}`}
              data-testid="token-budget-preview"
            >
              {budgetPreview.label}
            </span>
          </div>
          <input
            id="bot-token-budget-input"
            type="number"
            min={0}
            step={100000}
            className="ui-input mono"
            placeholder="默认 10000000（填 0 表示无上限）"
            value={tokenBudgetPerRoot}
            onChange={(e) => onTokenBudgetPerRootChange(e.target.value)}
          />
          {/* Preset chips — Craft 3.0 .ui-btn-selected / .ui-btn-subtle */}
          <div className="v2-budget-presets" data-testid="token-budget-presets">
            {(
              [
                { label: "10M", value: "10000000" },
                { label: "50M", value: "50000000" },
                { label: "100M", value: "100000000" },
                { label: "无上限", value: "0" },
              ] as const
            ).map((preset) => {
              const active = tokenBudgetPerRoot.trim() === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  data-testid={`token-budget-preset-${preset.value}`}
                  className={`ui-btn ui-btn-xs ${active ? "ui-btn-selected" : "ui-btn-subtle"}`}
                  onClick={() => onTokenBudgetPerRootChange(preset.value)}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          <div className="nous-field-hint" style={{ marginTop: 4 }}>
            系统默认 <code className="mono">10,000,000</code>（缓存命中按 10% 折算）；填{" "}
            <code className="mono">0</code> 表示不设上限。
          </div>
        </div>
      </div>
    </section>
  );
}
