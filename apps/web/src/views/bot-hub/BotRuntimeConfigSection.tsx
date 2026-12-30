import type React from "react";
import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  DEFAULT_MCP_TOOL_GROUPS,
  MCP_TOOL_GROUP_META,
  MCP_TOOL_GROUP_PRESETS,
  MCP_TOOL_GROUPS,
  formatNodeDisplay,
  resetProviderCircuit,
  type BotSummary,
  type McpToolGroup,
  type NodeSummary,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type ProviderHealthEntry,
} from "../../lib/api.js";
import { toast } from "sonner";
import {
  SKILL_SCOPE_LABELS,
  stringListsEqual,
  type EditableFallbackProviderTarget,
  type SkillCatalogItem,
} from "./helpers.js";

export interface BotRuntimeConfigSectionProps {
  hubUrl: string;
  bot: BotSummary;
  nodes: NodeSummary[];
  projects: ProjectSummary[];
  isConfigDirty: boolean;
  // Identity & execution target
  name: string;
  onNameChange: (v: string) => void;
  description: string;
  onDescriptionChange: (v: string) => void;
  descTextareaRef: React.RefObject<HTMLTextAreaElement | null>;
  defaultNodeId: string;
  onDefaultNodeIdChange: (v: string) => void;
  homeDir: string;
  onHomeDirChange: (v: string) => void;
  defaultProjectId: string;
  onDefaultProjectIdChange: (v: string) => void;
  // Model & reasoning
  providerCatalog: ProviderCatalogEntry[];
  providerOptions: Array<{ id: string; label: string }>;
  modelOptions: Array<{ id: string; label: string }>;
  defaultProvider: string;
  onDefaultProviderChange: (v: string) => void;
  defaultModel: string;
  onDefaultModelChange: (v: string) => void;
  customModelMode: boolean;
  onToggleCustomModelMode: () => void;
  defaultEffort: string;
  onDefaultEffortChange: (v: string) => void;
  // Permissions slot (rendered between Model and Skills so card order stays natural)
  permissionsSection?: React.ReactNode;
  // Skills & Skill Packs
  availableSkills: SkillCatalogItem[];
  compiledSkillsSnapshot: Array<{ name: string; description: string; scope?: string }>;
  enabledSkillsList: string[];
  onEnabledSkillsChange: (next: string[]) => void;
  onAddEnabledSkill: (raw: string) => void;
  onToggleEnabledSkill: (name: string) => void;
  skillInputDraft: string;
  onSkillInputDraftChange: (v: string) => void;
  filteredSkillSuggestions: SkillCatalogItem[];
  skillPacksList: string[];
  onSkillPacksChange: (next: string[]) => void;
  onAddSkillPack: (raw: string) => void;
  onToggleSkillPack: (pack: string) => void;
  packInputDraft: string;
  onPackInputDraftChange: (v: string) => void;
  filteredPackSuggestions: string[];
  // Tool groups
  toolGroupsTestId?: string;
  toolGroupsList: McpToolGroup[];
  onToggleToolGroup: (group: McpToolGroup) => void;
  onApplyToolGroupPreset: (preset: keyof typeof MCP_TOOL_GROUP_PRESETS | "default") => void;
  // External MCP servers slot (allows BotHubView to render <BotMcpServersCard key={bot.id} ... />)
  mcpServersSlot?: React.ReactNode;
  // Auto-Failover & Circuit Health
  failoverEnabled: boolean;
  onFailoverEnabledChange: (v: boolean) => void;
  failoverMaxAttempts: string;
  onFailoverMaxAttemptsChange: (v: string) => void;
  failoverFailureThreshold: string;
  onFailoverFailureThresholdChange: (v: string) => void;
  failoverCooldownSec: string;
  onFailoverCooldownSecChange: (v: string) => void;
  fallbackProvidersList: EditableFallbackProviderTarget[];
  onFallbackProvidersChange: React.Dispatch<React.SetStateAction<EditableFallbackProviderTarget[]>>;
  fallbackAddRow: React.ReactNode;
  providerHealthEntries: ProviderHealthEntry[];
  loadingProviderHealth: boolean;
  onReloadProviderHealth: () => Promise<void>;
}

export function BotRuntimeConfigSection({
  hubUrl,
  bot,
  nodes,
  projects,
  isConfigDirty,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  descTextareaRef,
  defaultNodeId,
  onDefaultNodeIdChange,
  homeDir,
  onHomeDirChange,
  defaultProjectId,
  onDefaultProjectIdChange,
  providerCatalog,
  providerOptions,
  modelOptions,
  defaultProvider,
  onDefaultProviderChange,
  defaultModel,
  onDefaultModelChange,
  customModelMode,
  onToggleCustomModelMode,
  defaultEffort,
  onDefaultEffortChange,
  permissionsSection,
  availableSkills,
  compiledSkillsSnapshot,
  enabledSkillsList,
  onEnabledSkillsChange,
  onAddEnabledSkill,
  onToggleEnabledSkill,
  skillInputDraft,
  onSkillInputDraftChange,
  filteredSkillSuggestions,
  skillPacksList,
  onSkillPacksChange,
  onAddSkillPack,
  onToggleSkillPack,
  packInputDraft,
  onPackInputDraftChange,
  filteredPackSuggestions,
  toolGroupsTestId = "bot-tool-groups-section",
  toolGroupsList,
  onToggleToolGroup,
  onApplyToolGroupPreset,
  mcpServersSlot,
  failoverEnabled,
  onFailoverEnabledChange,
  failoverMaxAttempts,
  onFailoverMaxAttemptsChange,
  failoverFailureThreshold,
  onFailoverFailureThresholdChange,
  failoverCooldownSec,
  onFailoverCooldownSecChange,
  fallbackProvidersList,
  onFallbackProvidersChange,
  fallbackAddRow,
  providerHealthEntries,
  loadingProviderHealth,
  onReloadProviderHealth,
}: BotRuntimeConfigSectionProps) {
  const [skillDropdownOpen, setSkillDropdownOpen] = useState(false);
  const [packDropdownOpen, setPackDropdownOpen] = useState(false);
  const [hoveredPack, setHoveredPack] = useState<string | null>(null);
  const [resettingCircuitKey, setResettingCircuitKey] = useState<string | null>(null);
  const skillIme = useImeCompositionGuard();
  const packIme = useImeCompositionGuard();

  return (
    <>
      {/* Card 1: Identity & Execution Target */}
      <section className="nous-studio-card">
        <div className="nous-studio-section-head">
          <div>
            <div className="nous-studio-section-title">基本身份与执行节点</div>
            <div className="nous-studio-section-desc">
              设置 Bot 的显示名称、职责定位以及默认执行机器与工作区。
            </div>
          </div>
          {isConfigDirty && <span className="ui-badge ui-badge-warn">有未保存修改</span>}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 12 }}>
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Bot 名称</label>
            <input className="ui-input" value={name} onChange={(e) => onNameChange(e.target.value)} />
          </div>
          <div>
            <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              <span>默认执行节点</span>
              <span className="nous-field-tech-tag">defaultNodeId</span>
            </label>
            <select className="ui-select" value={defaultNodeId} onChange={(e) => onDefaultNodeIdChange(e.target.value)}>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {formatNodeDisplay(n)} ({n.status === "online" ? "在线" : "离线"})
                </option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
            职责描述（可选，供多 Bot 委派发现）
          </label>
          <textarea
            ref={descTextareaRef}
            rows={2}
            className="ui-textarea"
            style={{ resize: "vertical", minHeight: 54, lineHeight: 1.5 }}
            placeholder="例如：专注后端架构审阅与只读问题排查（留空时自动提取 SOUL.md 首段）"
            value={description}
            onChange={(e) => onDescriptionChange(e.target.value)}
          />
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 12 }}>
          <div>
            <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              <span>默认工作区目录</span>
              <span className="nous-field-tech-tag">homeDir</span>
            </label>
            <input className="ui-input mono" value={homeDir} onChange={(e) => onHomeDirChange(e.target.value)} />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              默认关联项目仓库（可选）
            </label>
            <select
              className="ui-select"
              value={defaultProjectId}
              onChange={(e) => onDefaultProjectIdChange(e.target.value)}
            >
              <option value="">不绑定默认项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.defaultBranch} · {p.nodeId})
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Card 2: Model & Reasoning */}
      <section className="nous-studio-card">
        <div>
          <div className="nous-studio-section-title">模型与推理档位</div>
          <div className="nous-studio-section-desc">
            配置新建会话时的默认模型供应方、模型版本与思考深度。
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))", gap: 12 }}>
          <div>
            <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              <span>默认模型供应方</span>
              <span className="nous-field-tech-tag">provider</span>
            </label>
            <select
              className="ui-select mono"
              value={defaultProvider}
              onChange={(e) => {
                const nextProvider = e.target.value;
                onDefaultProviderChange(nextProvider);
                const entry = providerCatalog.find((p) => p.id === nextProvider);
                if (entry?.defaultModel && !customModelMode) {
                  onDefaultModelChange(entry.defaultModel);
                }
              }}
            >
              {providerOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} ({p.id})
                </option>
              ))}
            </select>
          </div>

          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
              <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
                <span>默认模型</span>
                <span className="nous-field-tech-tag">model</span>
              </label>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 18, fontSize: 11, padding: "0 4px" }}
                onClick={onToggleCustomModelMode}
              >
                {customModelMode ? "从预设选择" : "手动输入"}
              </button>
            </div>
            {customModelMode || modelOptions.length === 0 ? (
              <input
                className="ui-input mono"
                value={defaultModel}
                onChange={(e) => onDefaultModelChange(e.target.value)}
                placeholder="输入模型 ID..."
              />
            ) : (
              <select
                className="ui-select mono"
                value={defaultModel}
                onChange={(e) => onDefaultModelChange(e.target.value)}
              >
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
              <span>默认思考深度</span>
              <span className="nous-field-tech-tag">effort</span>
            </label>
            <select
              className="ui-select mono"
              value={defaultEffort}
              onChange={(e) => onDefaultEffortChange(e.target.value)}
            >
              <option value="off">关闭推理 (off)</option>
              <option value="minimal">极简推理 (minimal)</option>
              <option value="low">快速响应 (low)</option>
              <option value="medium">均衡模式 (medium)</option>
              <option value="high">深度推理 (high)</option>
              <option value="xhigh">极限推理 (xhigh)</option>
              <option value="max">最高深度 (max)</option>
            </select>
          </div>
        </div>
      </section>

      {/* Card 3: Security, Permissions & Guardrails slot */}
      {permissionsSection}

      {/* Card 4: Visual Multi-Select Capsule Pickers for Skills & Skill Packs */}
      <section className="nous-studio-card">
        <div className="nous-studio-section-head">
          <div>
            <div className="nous-studio-section-title">技能白名单与技能包</div>
            <div className="nous-studio-section-desc">
              控制该 Bot 启动时可见的知识技能；留空或选择 <code className="mono">*</code> 时自动启用全部可见技能。
            </div>
          </div>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 340px), 1fr))",
            gap: 14,
          }}
        >
          {/* Enabled Skills Capsule Picker */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
                <span>启用技能</span>
                <span className="nous-field-tech-tag">enabledSkills</span>
              </label>
              <div style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  style={{ height: 20, fontSize: 11 }}
                  onClick={() => onEnabledSkillsChange(["*"])}
                >
                  全部 (*)
                </button>
                {enabledSkillsList.length > 0 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    style={{ height: 20, fontSize: 11 }}
                    onClick={() => onEnabledSkillsChange([])}
                  >
                    清空
                  </button>
                )}
              </div>
            </div>

            <div
              style={{
                minHeight: 38,
                padding: "6px 8px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              {enabledSkillsList.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {skillPacksList.length > 0
                    ? "当前仅按右侧技能包过滤技能"
                    : "全部可用技能生效（默认）"}
                </span>
              ) : (
                enabledSkillsList.map((skill) => {
                  const info = availableSkills.find((s) => s.name === skill);
                  return (
                    <span
                      key={skill}
                      className="ui-badge ui-badge-accent mono"
                      title={info?.description || skill}
                      style={{ padding: "2px 6px 2px 8px", gap: 4 }}
                    >
                      <span>{skill === "*" ? "* (全部技能)" : skill}</span>
                      <button
                        type="button"
                        aria-label={`移除技能 ${skill}`}
                        onClick={() =>
                          onEnabledSkillsChange(enabledSkillsList.filter((item) => item !== skill))
                        }
                        style={{
                          border: "none",
                          background: "transparent",
                          color: "inherit",
                          cursor: "pointer",
                          padding: 0,
                          display: "inline-flex",
                        }}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  );
                })
              )}
            </div>

            <div style={{ position: "relative" }}>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ui-input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  placeholder="搜索可选技能或输入自定义名称后回车..."
                  value={skillInputDraft}
                  onFocus={() => setSkillDropdownOpen(true)}
                  onBlur={() => window.setTimeout(() => setSkillDropdownOpen(false), 160)}
                  onChange={(e) => {
                    onSkillInputDraftChange(e.target.value);
                    setSkillDropdownOpen(true);
                  }}
                  {...skillIme.compositionProps}
                  onKeyDown={(e) => {
                    if (skillIme.isImeEnterOrComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onAddEnabledSkill(skillInputDraft);
                    }
                  }}
                />
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  style={{ height: 32, padding: "0 10px" }}
                  disabled={!skillInputDraft.trim()}
                  onClick={() => onAddEnabledSkill(skillInputDraft)}
                >
                  <Plus size={12} />
                  <span>添加</span>
                </button>
              </div>

              {skillDropdownOpen && filteredSkillSuggestions.length > 0 && (
                <div
                  className="radix-menu"
                  style={{
                    position: "absolute",
                    top: "calc(100% + 4px)",
                    left: 0,
                    right: 0,
                    maxHeight: 210,
                    overflowY: "auto",
                  }}
                >
                  {filteredSkillSuggestions.map((item) => {
                    const selected = enabledSkillsList.includes(item.name);
                    return (
                      <button
                        key={item.name}
                        type="button"
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          textAlign: "left",
                        }}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onToggleEnabledSkill(item.name);
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                              {item.name}
                            </span>
                            <span className="ui-badge" style={{ fontSize: 10 }}>
                              {SKILL_SCOPE_LABELS[item.scope]}
                            </span>
                          </div>
                          {item.description && (
                            <div
                              style={{
                                fontSize: 11,
                                color: "var(--text-muted)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                marginTop: 2,
                              }}
                            >
                              {item.description}
                            </div>
                          )}
                        </div>
                        {selected && <Check size={13} color="var(--accent-primary)" style={{ flexShrink: 0 }} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Skill Packs Capsule Picker */}
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <label className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
                <span>复用技能包</span>
                <span className="nous-field-tech-tag">skillPacks</span>
              </label>
              {skillPacksList.length > 0 && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  style={{ height: 20, fontSize: 11 }}
                  onClick={() => onSkillPacksChange([])}
                >
                  清空
                </button>
              )}
            </div>

            <div
              style={{
                minHeight: 38,
                padding: "6px 8px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              {skillPacksList.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  未绑定技能包（可按角色复用 <code className="mono">packs/*.json</code>）
                </span>
              ) : (
                skillPacksList.map((pack) => (
                  <span
                    key={pack}
                    className="ui-badge ui-badge-ok mono"
                    onMouseEnter={() => setHoveredPack(pack)}
                    onMouseLeave={() => setHoveredPack((cur) => (cur === pack ? null : cur))}
                    title={`Skill Pack: packs/${pack}.json`}
                    style={{ padding: "2px 6px 2px 8px", gap: 4, cursor: "default" }}
                  >
                    <Package size={10} />
                    <span>{pack}</span>
                    <button
                      type="button"
                      aria-label={`移除 Skill Pack ${pack}`}
                      onClick={() =>
                        onSkillPacksChange(skillPacksList.filter((item) => item !== pack))
                      }
                      style={{
                        border: "none",
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                        padding: 0,
                        display: "inline-flex",
                      }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))
              )}
            </div>

            {hoveredPack && (
              <div
                style={{
                  padding: "7px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 11.5,
                  color: "var(--text-secondary)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                  <Package size={12} color="var(--accent-teal)" />
                  <span className="mono">packs/{hoveredPack}.json</span>
                </div>
                {compiledSkillsSnapshot.length > 0 && (bot.skillPacks ?? []).includes(hoveredPack) ? (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    <span style={{ color: "var(--text-muted)" }}>当前已编译技能：</span>
                    {compiledSkillsSnapshot.slice(0, 8).map((s) => (
                      <span key={s.name} className="ui-badge mono" style={{ fontSize: 10 }}>
                        {s.name}
                      </span>
                    ))}
                    {compiledSkillsSnapshot.length > 8 && (
                      <span style={{ color: "var(--text-muted)" }}>
                        +{compiledSkillsSnapshot.length - 8} 项
                      </span>
                    )}
                  </div>
                ) : (
                  <div style={{ color: "var(--text-muted)" }}>
                    保存配置后将自动解析该技能包内的清单并注入编译后 System Prompt。
                  </div>
                )}
              </div>
            )}

            <div style={{ position: "relative" }}>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="ui-input mono"
                  style={{ flex: 1, fontSize: 12 }}
                  placeholder="选择已有技能包或输入自定义名称后回车..."
                  value={packInputDraft}
                  onFocus={() => setPackDropdownOpen(true)}
                  onBlur={() => window.setTimeout(() => setPackDropdownOpen(false), 160)}
                  onChange={(e) => {
                    onPackInputDraftChange(e.target.value);
                    setPackDropdownOpen(true);
                  }}
                  {...packIme.compositionProps}
                  onKeyDown={(e) => {
                    if (packIme.isImeEnterOrComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      onAddSkillPack(packInputDraft);
                    }
                  }}
                />
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  style={{ height: 32, padding: "0 10px" }}
                  disabled={!packInputDraft.trim()}
                  onClick={() => onAddSkillPack(packInputDraft)}
                >
                  <Plus size={12} />
                  <span>添加</span>
                </button>
              </div>

              {packDropdownOpen && filteredPackSuggestions.length > 0 && (
                <div
                  className="radix-menu"
                  style={{
                    position: "absolute",
                    top: "calc(100% + 4px)",
                    left: 0,
                    right: 0,
                    maxHeight: 180,
                    overflowY: "auto",
                  }}
                >
                  {filteredPackSuggestions.map((pack) => {
                    const selected = skillPacksList.includes(pack);
                    return (
                      <button
                        key={pack}
                        type="button"
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          textAlign: "left",
                        }}
                        onMouseEnter={() => setHoveredPack(pack)}
                        onMouseLeave={() => setHoveredPack((cur) => (cur === pack ? null : cur))}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onToggleSkillPack(pack);
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <Package size={12} color="var(--accent-teal)" />
                          <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>
                            {pack}
                          </span>
                        </span>
                        {selected && <Check size={13} color="var(--accent-primary)" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Card 5: Tool Capability Groups (de-jargonized from Cache-Safe MCP Tool Groups) */}
      <section data-testid={toolGroupsTestId} className="nous-studio-card">
        <div className="nous-studio-section-head">
          <div>
            <div className="nous-studio-section-title">
              <span>工具能力分组</span>
              <span className="nous-field-tech-tag">MCP · toolGroups</span>
            </div>
            <div className="nous-studio-section-desc">
              按需裁剪该 Bot 可调用的内置工具集合，减少上下文开销并稳定缓存命中率；调整仅对新会话生效。
            </div>
          </div>
          <span className="ui-badge mono">
            {toolGroupsList.length === 0 ? "默认 (自动检测)" : `已选 ${toolGroupsList.length} 组`}
          </span>
        </div>

        {/* Preset chips — Craft 3.0 .ui-btn-selected / .ui-btn-subtle */}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          <button
            type="button"
            className={`ui-btn ui-btn-xs ${toolGroupsList.length === 0 ? "ui-btn-selected" : "ui-btn-subtle"}`}
            onClick={() => onApplyToolGroupPreset("default")}
          >
            默认 (自动)
          </button>
          {(Object.keys(MCP_TOOL_GROUP_PRESETS) as Array<keyof typeof MCP_TOOL_GROUP_PRESETS>).map(
            (presetKey) => {
              const preset = MCP_TOOL_GROUP_PRESETS[presetKey];
              const sortedPreset = [...preset.groups].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              const isActive =
                toolGroupsList.length > 0 && stringListsEqual(toolGroupsList, sortedPreset);
              return (
                <button
                  key={presetKey}
                  type="button"
                  className={`ui-btn ui-btn-xs ${isActive ? "ui-btn-selected" : "ui-btn-subtle"}`}
                  onClick={() => onApplyToolGroupPreset(presetKey)}
                >
                  {preset.label}
                </button>
              );
            },
          )}
        </div>

        {/* Toggleable group chips */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: 8,
          }}
        >
          {MCP_TOOL_GROUPS.map((grp) => {
            const meta = MCP_TOOL_GROUP_META[grp];
            const isDefaultAuto = toolGroupsList.length === 0;
            const enabled = isDefaultAuto
              ? DEFAULT_MCP_TOOL_GROUPS.includes(grp)
              : toolGroupsList.includes(grp);
            const lockedCore = !isDefaultAuto && grp === "core";
            return (
              <button
                key={grp}
                type="button"
                data-testid={`tool-group-chip-${grp}`}
                disabled={lockedCore}
                onClick={() => onToggleToolGroup(grp)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 3,
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  border: `1px solid ${enabled ? "var(--accent-primary)" : "var(--border-hairline)"}`,
                  background: enabled ? "var(--accent-soft)" : "var(--bg-subtle)",
                  color: "var(--text-primary)",
                  textAlign: "left",
                  cursor: lockedCore ? "default" : "pointer",
                  opacity: enabled ? 1 : 0.7,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", gap: 6 }}>
                  <span className="mono" style={{ fontSize: 12, fontWeight: 650 }}>
                    {grp}
                  </span>
                  {enabled && <Check size={12} color="var(--accent-primary)" />}
                </div>
                <span style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.35 }}>
                  {meta.description}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Card 5.5: External MCP Server Manager slot */}
      {mcpServersSlot}

      {/* Card 6: Provider Auto-Failover & Live Circuit Health */}
      <section data-testid="bot-failover-section" className="nous-studio-card">
        <div className="nous-studio-section-head">
          <div>
            <div className="nous-studio-section-title">
              <ShieldAlert size={14} color="var(--accent-primary)" />
              <span>模型自动容灾与熔断保护</span>
              <span className="nous-field-tech-tag">Auto-Failover</span>
            </div>
            <div className="nous-studio-section-desc">
              仅当本轮尚未产生写操作副作用时自动切换重试；若已执行写入则切换至备用模型供下轮接续，避免重复副作用。
            </div>
          </div>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}>
            <input
              type="checkbox"
              data-testid="failover-enabled-toggle"
              checked={failoverEnabled}
              onChange={(e) => onFailoverEnabledChange(e.target.checked)}
            />
            <span>{failoverEnabled ? "已启用容灾" : "已关闭"}</span>
          </label>
        </div>

        {/* Failover policy numeric parameters */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
          <div>
            <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
              单轮最大重试次数 (0-4)
            </label>
            <input
              type="number"
              min={0}
              max={4}
              className="ui-input mono"
              value={failoverMaxAttempts}
              onChange={(e) => onFailoverMaxAttemptsChange(e.target.value)}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
              熔断失败阈值 (1-10)
            </label>
            <input
              type="number"
              min={1}
              max={10}
              className="ui-input mono"
              value={failoverFailureThreshold}
              onChange={(e) => onFailoverFailureThresholdChange(e.target.value)}
            />
          </div>
          <div>
            <label style={{ display: "block", fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
              熔断冷却时间 (秒, 5-3600)
            </label>
            <input
              type="number"
              min={5}
              max={3600}
              className="ui-input mono"
              value={failoverCooldownSec}
              onChange={(e) => onFailoverCooldownSecChange(e.target.value)}
            />
          </div>
        </div>

        {/* Ordered Fallback Providers list */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
            <span>备用模型优先级链</span>
            <span className="nous-field-tech-tag">fallbackProviders</span>
          </div>
          {fallbackProvidersList.length === 0 ? (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "var(--radius-sm)",
                border: "1px dashed var(--border-hairline)",
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              尚未配置备用模型（遇限流、配额耗尽或服务异常时可按序自动切换）
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {fallbackProvidersList.map((entry, idx) => (
                <div
                  key={`${entry.provider}:${entry.model}:${idx}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    padding: "6px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
                    <span className="ui-badge mono">#{idx + 1}</span>
                    <span className="mono" style={{ fontWeight: 600 }}>{entry.provider}</span>
                    <span style={{ color: "var(--text-muted)" }}>/</span>
                    <span className="mono">{entry.model}</span>
                    {entry.effort && <span className="ui-badge mono">{entry.effort}</span>}
                  </span>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={idx === 0}
                      title="上移优先级"
                      aria-label="上移优先级"
                      onClick={() =>
                        onFallbackProvidersChange((prev) => {
                          if (idx === 0) return prev;
                          const next = [...prev];
                          const cur = next[idx]!;
                          next[idx] = next[idx - 1]!;
                          next[idx - 1] = cur;
                          return next;
                        })
                      }
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      disabled={idx === fallbackProvidersList.length - 1}
                      title="下移优先级"
                      aria-label="下移优先级"
                      onClick={() =>
                        onFallbackProvidersChange((prev) => {
                          if (idx >= prev.length - 1) return prev;
                          const next = [...prev];
                          const cur = next[idx]!;
                          next[idx] = next[idx + 1]!;
                          next[idx + 1] = cur;
                          return next;
                        })
                      }
                    >
                      <ArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      title="移除备用 Provider"
                      aria-label="移除备用 Provider"
                      onClick={() =>
                        onFallbackProvidersChange((prev) => prev.filter((_, i) => i !== idx))
                      }
                    >
                      <X size={12} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}

          {fallbackAddRow}
        </div>

        {/* Live Circuit Breaker Health Pills */}
        <div
          style={{
            borderTop: "1px solid var(--border-hairline)",
            paddingTop: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span className="nous-field-label-row" style={{ fontSize: 12, fontWeight: 600 }}>
              <span>实时熔断器状态</span>
              <span className="nous-field-tech-tag">Circuit Health</span>
            </span>
            <button
              type="button"
              className="ui-btn ui-btn-subtle ui-btn-xs"
              disabled={loadingProviderHealth}
              onClick={() => void onReloadProviderHealth()}
            >
              <RefreshCw size={11} className={loadingProviderHealth ? "animate-spin" : ""} />
              <span>刷新</span>
            </button>
          </div>
          {providerHealthEntries.length === 0 ? (
            <div className="nous-field-hint">
              当前节点暂无熔断或失败记录，所有模型供应方处于健康状态。
            </div>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {providerHealthEntries.map((entry) => {
                const key = `${entry.nodeId}:${entry.provider}:${entry.model}`;
                const badgeClass =
                  entry.state === "open"
                    ? "ui-badge-danger"
                    : entry.state === "half_open"
                      ? "ui-badge-warn"
                      : "ui-badge-ok";
                return (
                  <div
                    key={key}
                    data-testid={`circuit-pill-${entry.provider}`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "4px 8px",
                      borderRadius: 999,
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-subtle)",
                      fontSize: 11.5,
                    }}
                  >
                    <span className="mono" style={{ fontWeight: 600 }}>
                      {entry.provider}/{entry.model}
                    </span>
                    <span className={`ui-badge ${badgeClass} mono`}>{entry.state}</span>
                    {entry.lastErrorClass && entry.state !== "closed" && (
                      <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {entry.lastErrorClass} ({entry.consecutiveFailures}/{entry.failureThreshold})
                      </span>
                    )}
                    {entry.state !== "closed" && (
                      <button
                        type="button"
                        className="ui-btn ui-btn-ghost ui-btn-xs"
                        style={{ height: 20, padding: "0 6px", fontSize: 10.5 }}
                        disabled={resettingCircuitKey === key}
                        onClick={async () => {
                          setResettingCircuitKey(key);
                          try {
                            await resetProviderCircuit(hubUrl, {
                              nodeId: entry.nodeId,
                              provider: entry.provider,
                              model: entry.model,
                            });
                            toast.success(`已重置 ${entry.provider}/${entry.model} 熔断器`);
                            await onReloadProviderHealth();
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : "重置熔断器失败");
                          } finally {
                            setResettingCircuitKey(null);
                          }
                        }}
                      >
                        <RotateCcw size={10} />
                        <span>重置</span>
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
