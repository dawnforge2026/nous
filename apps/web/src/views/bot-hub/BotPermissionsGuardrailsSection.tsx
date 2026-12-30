import type React from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  ApprovalRuleOverrideMode,
  BotSummary,
  PermissionCapability,
} from "../../lib/api.js";
import {
  APPROVAL_RULE_OVERRIDE_OPTIONS,
  CONFIGURABLE_SOFT_L2_RULES,
  PERMISSION_HELP,
  parseMultilineOrCsvList,
} from "./helpers.js";

export interface BotPermissionsGuardrailsSectionProps {
  bot: BotSummary;
  permissionPolicy: PermissionCapability;
  onPermissionPolicyChange: (next: PermissionCapability) => void;
  acpPermissionPolicy: "auto_l1" | "strict_ask" | "bypass";
  onAcpPermissionPolicyChange: (next: "auto_l1" | "strict_ask" | "bypass") => void;
  maxDelegationDepth: string;
  onMaxDelegationDepthChange: (next: string) => void;
  tokenBudgetPerRoot: string;
  onTokenBudgetPerRootChange: (next: string) => void;
  budgetPreview: { label: string; isError: boolean };
  approvalRulesOpen: boolean;
  onToggleApprovalRulesOpen: () => void;
  safeCleanRootsText: string;
  onSafeCleanRootsTextChange: (next: string) => void;
  protectedBranchesText: string;
  onProtectedBranchesTextChange: (next: string) => void;
  softRuleOverrides: Record<string, ApprovalRuleOverrideMode>;
  onSoftRuleOverridesChange: React.Dispatch<
    React.SetStateAction<Record<string, ApprovalRuleOverrideMode>>
  >;
}

export function BotPermissionsGuardrailsSection({
  bot,
  permissionPolicy,
  onPermissionPolicyChange,
  acpPermissionPolicy,
  onAcpPermissionPolicyChange,
  maxDelegationDepth,
  onMaxDelegationDepthChange,
  tokenBudgetPerRoot,
  onTokenBudgetPerRootChange,
  budgetPreview,
  approvalRulesOpen,
  onToggleApprovalRulesOpen,
  safeCleanRootsText,
  onSafeCleanRootsTextChange,
  protectedBranchesText,
  onProtectedBranchesTextChange,
  softRuleOverrides,
  onSoftRuleOverridesChange,
}: BotPermissionsGuardrailsSectionProps) {
  const safeCleanCount = parseMultilineOrCsvList(safeCleanRootsText).length;
  const overrideCount = Object.keys(softRuleOverrides).length;

  return (
    <section className="nous-studio-card">
      <div>
        <div className="nous-studio-section-title">权限护栏与多 Bot 委派配额</div>
        <div className="nous-studio-section-desc">
          设置该 Bot 的读写权限上限、审批拦截策略、子任务委派深度与单任务 Token 预算。
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
          gap: 14,
        }}
      >
        <div>
          <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
            <span>Bot 能力上限</span>
            <span className="nous-field-tech-tag">permissionPolicy</span>
          </label>
          <select
            className="ui-select"
            value={permissionPolicy}
            onChange={(e) => onPermissionPolicyChange(e.target.value as PermissionCapability)}
          >
            <option value="L0">只读模式 · 禁止写文件与执行命令 (L0)</option>
            <option value="L1">可读写模式 · 高危操作强制审批 (L1)</option>
          </select>
          <div className="nous-field-hint" style={{ marginTop: 4 }}>
            {PERMISSION_HELP[permissionPolicy]}
          </div>
          {bot.permissionPolicy?.trim().toUpperCase() === "L2" && (
            <div
              style={{
                fontSize: 11.5,
                color: "var(--accent-primary)",
                marginTop: 4,
                lineHeight: 1.45,
              }}
            >
              该 Bot 历史记录为 L2，已按现行二态权限收敛展示为可读写模式（关键高危操作仍一律强制审批）。
            </div>
          )}
        </div>

        <div>
          <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
            <span>本地工具审批策略</span>
            <span className="nous-field-tech-tag">acpPermissionPolicy</span>
          </label>
          <select
            className="ui-select"
            value={acpPermissionPolicy}
            onChange={(e) =>
              onAcpPermissionPolicyChange(e.target.value as "auto_l1" | "strict_ask" | "bypass")
            }
          >
            <option value="auto_l1">常规自动放行 / 高危人工审批（推荐 · auto_l1）</option>
            <option value="strict_ask">每次本地写操作均人工确认（strict_ask）</option>
            <option value="bypass">本地工具免审 · 仅限隔离沙箱（bypass）</option>
          </select>
          <div className="nous-field-hint" style={{ marginTop: 4 }}>
            仅控制节点本地工具确认频率；只读硬限制与关键高危审批永远不受免审影响。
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

      {/* Collapsible Fine-Grained Approval Rules */}
      <div
        data-testid="bot-approval-rules-section"
        style={{
          marginTop: 4,
          borderTop: "1px solid var(--border-hairline)",
          paddingTop: 12,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <button
          type="button"
          data-testid="toggle-approval-rules-btn"
          onClick={onToggleApprovalRulesOpen}
          style={{
            border: "none",
            background: "transparent",
            padding: 0,
            cursor: "pointer",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            color: "var(--text-primary)",
            textAlign: "left",
          }}
        >
          <span className="nous-field-label-row" style={{ fontSize: 12.5, fontWeight: 650 }}>
            {approvalRulesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <span>细粒度审批规则</span>
            <span className="nous-field-tech-tag">approvalRules</span>
          </span>
          <span className="ui-badge mono" style={{ fontSize: 11 }}>
            {overrideCount > 0 || safeCleanCount > 0
              ? `${overrideCount} 项覆盖 · ${safeCleanCount} 个清理目录`
              : "沿用默认规则"}
          </span>
        </button>

        {approvalRulesOpen && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 12,
              padding: 12,
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-subtle)",
            }}
          >
            <div className="nous-field-hint" style={{ lineHeight: 1.55 }}>
              仅允许为可记忆授权审批{" "}
              <span className="nous-field-tech-tag">Soft L2</span> 规则配置自定义策略。关键高危审批{" "}
              <span className="nous-field-tech-tag">Hard L2</span>（如{" "}
              <code className="mono">sudo</code>、<code className="mono">git push --force</code>、受保护分支推送、
              <code className="mono">git reset --hard</code>、<code className="mono">curl | sh</code>、
              <code className="mono">nous_channel_send</code>）永远不可降级。
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
                gap: 12,
              }}
            >
              <div>
                <label
                  htmlFor="bot-safe-clean-roots-input"
                  className="nous-field-label-row"
                  style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  <span>允许递归清理的工作区目录</span>
                  <span className="nous-field-tech-tag">safeCleanRoots</span>
                </label>
                <textarea
                  id="bot-safe-clean-roots-input"
                  className="ui-textarea mono"
                  rows={3}
                  placeholder="/workspace/.cache&#10;/data/builds"
                  value={safeCleanRootsText}
                  onChange={(e) => onSafeCleanRootsTextChange(e.target.value)}
                  style={{ fontSize: 12 }}
                />
                <div className="nous-field-hint" style={{ marginTop: 3 }}>
                  每行或逗号分隔一个绝对路径；仅放行其严格子目录的递归删除，禁止删除根目录本身或{" "}
                  <code className="mono">..</code>/通配符/符号链接逃逸。
                </div>
              </div>

              <div>
                <label
                  htmlFor="bot-protected-branches-input"
                  className="nous-field-label-row"
                  style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  <span>受保护分支模式</span>
                  <span className="nous-field-tech-tag">protectedBranchPatterns</span>
                </label>
                <textarea
                  id="bot-protected-branches-input"
                  className="ui-textarea mono"
                  rows={3}
                  placeholder="main, master, dev, develop, release/*, online*"
                  value={protectedBranchesText}
                  onChange={(e) => onProtectedBranchesTextChange(e.target.value)}
                  style={{ fontSize: 12 }}
                />
                <div className="nous-field-hint" style={{ marginTop: 3 }}>
                  推送到匹配分支将触发关键高危审批{" "}
                  <span className="nous-field-tech-tag">Hard L2 · git_push_dangerous</span>。
                </div>
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
                <span>可记忆授权审批规则覆盖</span>
                <span className="nous-field-tech-tag">Soft L2 · ruleOverrides</span>
              </div>
              {CONFIGURABLE_SOFT_L2_RULES.map((rule) => {
                const currentVal = softRuleOverrides[rule.id] ?? "";
                return (
                  <div
                    key={rule.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                    }}
                  >
                    <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                      <div className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
                        <span>{rule.label}</span>
                        <span className="nous-field-tech-tag">{rule.techTag}</span>
                      </div>
                      <div className="nous-field-hint" style={{ marginTop: 2 }}>
                        {rule.description}
                      </div>
                    </div>
                    <select
                      data-testid={`rule-override-select-${rule.id}`}
                      className="ui-select"
                      style={{ width: 190, fontSize: 12 }}
                      value={currentVal}
                      onChange={(e) => {
                        const next = e.target.value as "" | ApprovalRuleOverrideMode;
                        onSoftRuleOverridesChange((prev) => {
                          const copy = { ...prev };
                          if (!next) {
                            delete copy[rule.id];
                          } else {
                            copy[rule.id] = next;
                          }
                          return copy;
                        });
                      }}
                    >
                      {APPROVAL_RULE_OVERRIDE_OPTIONS.map((opt) => (
                        <option key={opt.value || "default"} value={opt.value}>
                          {opt.techTag ? `${opt.label} (${opt.techTag})` : opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
