import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  Bookmark,
  Check,
  Compass,
  Puzzle,
  Search,
  Settings2,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import type {
  ProviderNativeCapabilitiesSource,
  ProviderSlashCommand,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import {
  fetchPromptTemplates,
  filterPromptTemplates,
  mergeTemplateVariables,
  PROMPT_TEMPLATE_CATEGORY_LABELS,
  PROMPT_TEMPLATE_SOURCE_LABELS,
  PROMPT_TEMPLATES_CHANGED_EVENT,
  renderPromptTemplate,
  type PromptTemplateRecord,
} from "../../lib/prompt-templates.js";

/**
 * Loads Git-backed & built-in prompt templates for a Hub + optional Bot,
 * auto-refreshing whenever templates are saved or deleted in the manager modal.
 */
export function usePromptTemplates(hubUrl: string, botId?: string | null): PromptTemplateRecord[] {
  const [templates, setTemplates] = useState<PromptTemplateRecord[]>([]);
  useEffect(() => {
    if (!hubUrl) return;
    let cancelled = false;
    const ctrl = new AbortController();
    const load = () => {
      void fetchPromptTemplates(hubUrl, {
        ...(botId ? { botId } : {}),
        signal: ctrl.signal,
      })
        .then((list) => {
          if (!cancelled) setTemplates(list);
        })
        .catch(() => undefined);
    };
    load();
    const onChanged = () => load();
    window.addEventListener(PROMPT_TEMPLATES_CHANGED_EVENT, onChanged);
    return () => {
      cancelled = true;
      ctrl.abort();
      window.removeEventListener(PROMPT_TEMPLATES_CHANGED_EVENT, onChanged);
    };
  }, [hubUrl, botId]);
  return templates;
}

export type SlashPickerEntry =
  | { kind: "native"; id: string; command: ProviderSlashCommand }
  | { kind: "command"; id: string; cmd: string; desc: string }
  | { kind: "template"; id: string; template: PromptTemplateRecord }
  | { kind: "native_skill"; id: string; command: ProviderSlashCommand };

function scoreNativeSlashCommand(cmd: ProviderSlashCommand, qLower: string): number {
  if (!qLower) return 10;
  const nameLower = cmd.name.replace(/^\//, "").toLowerCase();
  const descLower = (cmd.description ?? "").toLowerCase();
  const tags = (cmd.semanticTags ?? []).map((t) => t.toLowerCase());

  if (nameLower === qLower) return 100;
  if (nameLower.startsWith(qLower)) return 90;
  if (tags.some((t) => t === qLower)) return 85;
  if (tags.some((t) => t.startsWith(qLower) || qLower.startsWith(t))) return 78;
  if (nameLower.includes(qLower)) return 70;
  if (tags.some((t) => t.includes(qLower))) return 65;
  if (descLower.includes(qLower)) return 55;
  return 0;
}

/**
 * Filters provider-advertised ACP slash commands into primary (`workflow` / `info`, plus searched `nous_remap`)
 * and search-only Tier 3 (`skill`) lists. Strictly excludes `action === "blocked"` commands and hides
 * Tier 3 skills when `query` is empty to prevent menu flooding.
 */
export function filterNativeSlashCommands(
  commands: readonly ProviderSlashCommand[],
  query: string,
): {
  primary: ProviderSlashCommand[];
  skills: ProviderSlashCommand[];
} {
  const qLower = query.trim().replace(/^\//, "").toLowerCase();
  const primaryScored: Array<{ cmd: ProviderSlashCommand; score: number; idx: number }> = [];
  const skillScored: Array<{ cmd: ProviderSlashCommand; score: number; idx: number }> = [];

  for (let idx = 0; idx < commands.length; idx++) {
    const cmd = commands[idx]!;
    if (cmd.action === "blocked") continue;

    if (cmd.action === "nous_remap") {
      // Surface remapped commands (e.g. /clear -> /new) when the user explicitly searches for them
      if (!qLower) continue;
      const score = scoreNativeSlashCommand(cmd, qLower);
      if (score > 0) {
        primaryScored.push({ cmd, score, idx });
      }
      continue;
    }

    if (cmd.tier === "skill") {
      // Tier 3 skill folding: NEVER show when query is empty
      if (!qLower) continue;
      const score = scoreNativeSlashCommand(cmd, qLower);
      if (score > 0) {
        skillScored.push({ cmd, score, idx });
      }
      continue;
    }

    if (cmd.tier === "workflow" || cmd.tier === "info") {
      const score = scoreNativeSlashCommand(cmd, qLower);
      if (score > 0) {
        primaryScored.push({ cmd, score, idx });
      }
    }
  }

  const tierWeight = (t: ProviderSlashCommand["tier"]) => (t === "workflow" ? 2 : t === "info" ? 1 : 0);
  primaryScored.sort(
    (a, b) =>
      b.score - a.score ||
      tierWeight(b.cmd.tier) - tierWeight(a.cmd.tier) ||
      a.idx - b.idx,
  );
  skillScored.sort((a, b) => b.score - a.score || a.idx - b.idx);

  return {
    primary: primaryScored.map((x) => x.cmd),
    skills: skillScored.map((x) => x.cmd),
  };
}

export function formatNativeCommandActionBadge(cmd: ProviderSlashCommand): string {
  switch (cmd.action) {
    case "mode_toggle":
      return "切模式";
    case "immediate":
      return "立即执行";
    case "nous_remap":
      return cmd.remapTarget ? `→ ${cmd.remapTarget}` : "Nous 快捷";
    case "prompt_prefix":
    default:
      return "<参数>";
  }
}

/**
 * Combines provider-native ACP slash commands, built-in Nous slash commands, and Git-backed
 * prompt templates into a single keyboard-navigable list for the composer `/` popover.
 *
 * When `nativeCommands` is provided, orders sections as:
 * 1. `⚡ 原生指令` (`native`: Tier 1 workflow + Tier 2 info + searched remaps)
 * 2. `🧭 Nous 快捷动作` (`command`)
 * 3. `📄 提示词模板` (`template`)
 * 4. `🧩 CLI 技能` (`native_skill`: Tier 3 skills, search-only)
 */
export function buildSlashPickerEntries(params: {
  templates: readonly PromptTemplateRecord[];
  commands: ReadonlyArray<{ readonly cmd: string; readonly desc: string }>;
  nativeCommands?: readonly ProviderSlashCommand[];
  query: string;
  includeCommands?: boolean;
}): SlashPickerEntry[] {
  const matchedTemplates = filterPromptTemplates(params.templates, params.query);
  const templateEntries: SlashPickerEntry[] = matchedTemplates.map((template) => ({
    kind: "template",
    id: `tpl:${template.name}`,
    template,
  }));

  const commandEntries: SlashPickerEntry[] = [];
  if (params.includeCommands !== false) {
    const qLower = params.query.trim().replace(/^\//, "").toLowerCase();
    const matchedCmds = params.commands.filter((c) => {
      if (!qLower) return true;
      const slug = c.cmd.replace(/^\//, "").toLowerCase();
      return slug.startsWith(qLower) || slug.includes(qLower) || c.desc.toLowerCase().includes(qLower);
    });
    for (const item of matchedCmds) {
      commandEntries.push({
        kind: "command",
        id: `cmd:${item.cmd}`,
        cmd: item.cmd,
        desc: item.desc,
      });
    }
  }

  // Backward-compatible ordering when caller does not supply nativeCommands
  if (params.nativeCommands === undefined) {
    return [...templateEntries, ...commandEntries];
  }

  const { primary, skills } = filterNativeSlashCommands(params.nativeCommands, params.query);
  const nativeEntries: SlashPickerEntry[] = primary.map((command) => ({
    kind: "native",
    id: `native:${command.name}`,
    command,
  }));
  const skillEntries: SlashPickerEntry[] = skills.map((command) => ({
    kind: "native_skill",
    id: `skill:${command.name}`,
    command,
  }));

  return [...nativeEntries, ...commandEntries, ...templateEntries, ...skillEntries];
}

export interface PromptTemplatePickerProps {
  open: boolean;
  /** "slash" when opened by typing `/` in composer; "popover" when opened via toolbar `/` button. */
  mode: "slash" | "popover";
  entries: readonly SlashPickerEntry[];
  activeIdx: number;
  onChangeActiveIdx: (idx: number) => void;
  providerBadge?: string | null;
  capabilitiesSource?: ProviderNativeCapabilitiesSource | null;
  /** True when Plan mode is currently active so `/plan` displays an active checkmark badge. */
  isPlanMode?: boolean;
  searchQuery?: string;
  onSearchQueryChange?: (q: string) => void;
  onSelectEntry: (entry: SlashPickerEntry) => void;
  onOpenManager: () => void;
  onClose: () => void;
}

export function PromptTemplatePicker({
  open,
  mode,
  entries,
  activeIdx,
  onChangeActiveIdx,
  providerBadge = null,
  capabilitiesSource = null,
  isPlanMode = false,
  searchQuery = "",
  onSearchQueryChange,
  onSelectEntry,
  onOpenManager,
  onClose,
}: PromptTemplatePickerProps) {
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const ime = useImeCompositionGuard();

  useEffect(() => {
    if (open && mode === "popover" && typeof window !== "undefined") {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [open, mode]);

  if (!open) return null;

  const nativeEntries = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(
      (x): x is { entry: Extract<SlashPickerEntry, { kind: "native" }>; idx: number } =>
        x.entry.kind === "native",
    );
  const commandEntries = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(
      (x): x is { entry: Extract<SlashPickerEntry, { kind: "command" }>; idx: number } =>
        x.entry.kind === "command",
    );
  const templateEntries = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(
      (x): x is { entry: Extract<SlashPickerEntry, { kind: "template" }>; idx: number } =>
        x.entry.kind === "template",
    );
  const skillEntries = entries
    .map((entry, idx) => ({ entry, idx }))
    .filter(
      (x): x is { entry: Extract<SlashPickerEntry, { kind: "native_skill" }>; idx: number } =>
        x.entry.kind === "native_skill",
    );

  // Preserve exact visual section order matching `entries` array so ArrowUp/ArrowDown never jumps
  const sectionOrder: Array<"native" | "command" | "template" | "native_skill"> = [];
  for (const entry of entries) {
    if (!sectionOrder.includes(entry.kind)) {
      sectionOrder.push(entry.kind);
    }
  }

  return (
    <div
      className="radix-menu nous-prompt-template-picker"
      data-testid="prompt-template-picker"
      data-picker-mode={mode}
      role="listbox"
      aria-label="原生指令、快捷动作与提示词模板"
      style={{
        position: "absolute",
        bottom: "calc(100% + 6px)",
        left: 0,
        width: "min(460px, 100%)",
        maxHeight: 390,
        display: "flex",
        flexDirection: "column",
        padding: 0,
        overflow: "hidden",
        zIndex: 45,
      }}
    >
      {mode === "popover" && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-subtle)",
          }}
        >
          <Search size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          <input
            ref={searchInputRef}
            type="text"
            data-testid="prompt-template-picker-search"
            value={searchQuery}
            onChange={(e) => onSearchQueryChange?.(e.target.value)}
            placeholder="搜索原生指令、快捷动作或提示词模板..."
            aria-label="搜索指令或提示词模板"
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isImeEnterOrComposing(e)) return;
              if (e.key === "ArrowDown" && entries.length > 0) {
                e.preventDefault();
                onChangeActiveIdx((activeIdx + 1) % entries.length);
              } else if (e.key === "ArrowUp" && entries.length > 0) {
                e.preventDefault();
                onChangeActiveIdx((activeIdx - 1 + entries.length) % entries.length);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "Enter" && entries.length > 0) {
                e.preventDefault();
                const picked = entries[activeIdx] ?? entries[0];
                if (picked) onSelectEntry(picked);
              }
            }}
            style={{
              flex: 1,
              minWidth: 0,
              border: "none",
              outline: "none",
              background: "transparent",
              color: "var(--text-primary)",
              fontSize: 12.5,
            }}
          />
          <button
            type="button"
            className="nous-icon-btn"
            style={{ width: 22, height: 22, minWidth: 22, minHeight: 22 }}
            onClick={onClose}
            aria-label="关闭指令与模板菜单"
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div style={{ overflowY: "auto", padding: 5, display: "flex", flexDirection: "column", gap: 2 }}>
        {entries.length === 0 ? (
          <div
            data-testid="prompt-template-picker-empty"
            style={{ padding: "14px 10px", textAlign: "center", fontSize: 12, color: "var(--text-muted)" }}
          >
            未找到匹配的指令或提示词模板
          </div>
        ) : (
          sectionOrder.map((sectionKind, sectionIdx) => {
            const hasBorderTop = sectionIdx > 0;
            if (sectionKind === "native" && nativeEntries.length > 0) {
              return (
                <div key="section-native" data-testid="slash-section-native">
                  <div
                    style={{
                      padding: hasBorderTop ? "5px 8px 2px" : "3px 8px 2px",
                      marginTop: hasBorderTop ? 3 : 0,
                      borderTop: hasBorderTop ? "1px solid var(--border-hairline)" : undefined,
                      fontSize: 10.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 5,
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      <Zap size={11} style={{ color: "var(--accent-primary)" }} />
                      <span>⚡ 原生指令</span>
                    </span>
                    {providerBadge && (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <span
                          className="ui-badge mono"
                          data-testid="slash-picker-provider-badge"
                          style={{ fontSize: 9.5, padding: "0 5px", lineHeight: "16px" }}
                        >
                          {providerBadge}
                        </span>
                        {capabilitiesSource === "fallback" && (
                          <span
                            className="ui-badge"
                            data-testid="slash-picker-fallback-badge"
                            title="内置基线能力目录，节点实时探测到达后将自动刷新"
                            style={{
                              fontSize: 9.5,
                              padding: "0 5px",
                              lineHeight: "16px",
                              color: "var(--text-faint)",
                              opacity: 0.85,
                            }}
                          >
                            基线
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  {nativeEntries.map(({ entry, idx }) => {
                    const cmd = entry.command;
                    const selected = idx === activeIdx;
                    const actionBadge = formatNativeCommandActionBadge(cmd);
                    const isPlanToggle =
                      cmd.action === "mode_toggle" ||
                      cmd.name.trim().replace(/^\//, "").toLowerCase() === "plan";
                    const isPlanActive = Boolean(isPlanToggle && isPlanMode);
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`native-slash-option-${cmd.name}`}
                        data-native-action={cmd.action}
                        data-active={isPlanActive ? "true" : "false"}
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                          flexDirection: "column",
                          alignItems: "stretch",
                          gap: 2,
                          padding: "6px 8px",
                          textAlign: "left",
                        }}
                        onMouseEnter={() => onChangeActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onSelectEntry(entry);
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <span className="mono" style={{ fontWeight: 650, fontSize: 12 }}>
                              /{cmd.name}
                            </span>
                            {cmd.inputHint && (
                              <span
                                className="mono"
                                style={{
                                  fontSize: 10.5,
                                  color: "var(--text-faint)",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {cmd.inputHint}
                              </span>
                            )}
                          </span>
                          <span
                            className={`ui-badge ${isPlanActive || cmd.action === "mode_toggle" || cmd.action === "immediate" ? "ui-badge-accent" : ""}`}
                            data-testid={isPlanToggle ? "native-slash-plan-badge" : undefined}
                            style={{
                              fontSize: 10,
                              padding: "0 5px",
                              flexShrink: 0,
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 3,
                            }}
                          >
                            {isPlanActive && <Check size={10.5} style={{ flexShrink: 0 }} />}
                            <span>{isPlanActive ? "已开启" : actionBadge}</span>
                          </span>
                        </div>
                        {cmd.description && (
                          <div
                            style={{
                              fontSize: 11,
                              color: "var(--text-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {cmd.description}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            }

            if (sectionKind === "command" && commandEntries.length > 0) {
              return (
                <div key="section-command" data-testid="slash-section-nous">
                  <div
                    style={{
                      padding: hasBorderTop ? "5px 8px 2px" : "3px 8px 2px",
                      marginTop: hasBorderTop ? 3 : 0,
                      borderTop: hasBorderTop ? "1px solid var(--border-hairline)" : undefined,
                      fontSize: 10.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Compass size={11} />
                    <span>🧭 Nous 快捷动作</span>
                  </div>
                  {commandEntries.map(({ entry, idx }) => {
                    const selected = idx === activeIdx;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`nous-slash-option-${entry.cmd.replace(/^\//, "")}`}
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                        }}
                        onMouseEnter={() => onChangeActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onSelectEntry(entry);
                        }}
                      >
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {entry.cmd}
                        </span>
                        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {entry.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            }

            if (sectionKind === "template" && templateEntries.length > 0) {
              return (
                <div key="section-template" data-testid="slash-section-templates">
                  <div
                    style={{
                      padding: hasBorderTop ? "5px 8px 2px" : "3px 8px 2px",
                      marginTop: hasBorderTop ? 3 : 0,
                      borderTop: hasBorderTop ? "1px solid var(--border-hairline)" : undefined,
                      fontSize: 10.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Bookmark size={11} />
                    <span>📄 提示词模板</span>
                  </div>
                  {templateEntries.map(({ entry, idx }) => {
                    const tpl = entry.template;
                    const selected = idx === activeIdx;
                    const catLabel = PROMPT_TEMPLATE_CATEGORY_LABELS[tpl.category] ?? tpl.category;
                    const sourceLabel = PROMPT_TEMPLATE_SOURCE_LABELS[tpl.source] ?? tpl.source;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`prompt-template-option-${tpl.name}`}
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                          flexDirection: "column",
                          alignItems: "stretch",
                          gap: 2,
                          padding: "6px 8px",
                          textAlign: "left",
                        }}
                        onMouseEnter={() => onChangeActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onSelectEntry(entry);
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <span className="mono" style={{ fontWeight: 650, fontSize: 12 }}>
                              /{tpl.name}
                            </span>
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 500,
                                color: "var(--text-primary)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {tpl.title}
                            </span>
                          </span>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                            <span className="ui-badge" style={{ fontSize: 10, padding: "0 5px" }}>
                              {catLabel}
                            </span>
                            <span
                              className={`ui-badge ${tpl.source === "builtin" ? "" : "ui-badge-accent"}`}
                              style={{ fontSize: 10, padding: "0 5px" }}
                            >
                              {sourceLabel}
                            </span>
                          </span>
                        </div>
                        {(tpl.description || tpl.variables.length > 0) && (
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 8,
                              fontSize: 11,
                              color: "var(--text-muted)",
                            }}
                          >
                            <span
                              style={{
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                flex: 1,
                                minWidth: 0,
                              }}
                            >
                              {tpl.description}
                            </span>
                            {tpl.variables.length > 0 && (
                              <span className="mono" style={{ fontSize: 10, color: "var(--text-faint)", flexShrink: 0 }}>
                                {tpl.variables.length} 变量
                              </span>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            }

            if (sectionKind === "native_skill" && skillEntries.length > 0) {
              return (
                <div key="section-skill" data-testid="slash-section-cli-skills">
                  <div
                    style={{
                      padding: hasBorderTop ? "5px 8px 2px" : "3px 8px 2px",
                      marginTop: hasBorderTop ? 3 : 0,
                      borderTop: hasBorderTop ? "1px solid var(--border-hairline)" : undefined,
                      fontSize: 10.5,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <Puzzle size={11} />
                    <span>🧩 CLI 技能</span>
                  </div>
                  {skillEntries.map(({ entry, idx }) => {
                    const cmd = entry.command;
                    const selected = idx === activeIdx;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`native-skill-option-${cmd.name}`}
                        className="radix-menu-item"
                        style={{
                          width: "100%",
                          border: "none",
                          background: selected ? "var(--bg-active)" : "transparent",
                          color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                          flexDirection: "column",
                          alignItems: "stretch",
                          gap: 2,
                          padding: "6px 8px",
                          textAlign: "left",
                        }}
                        onMouseEnter={() => onChangeActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          onSelectEntry(entry);
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <span className="mono" style={{ fontWeight: 650, fontSize: 12 }}>
                            /{cmd.name}
                          </span>
                          <span className="ui-badge" style={{ fontSize: 10, padding: "0 5px", flexShrink: 0 }}>
                            &lt;参数&gt;
                          </span>
                        </div>
                        {cmd.description && (
                          <div
                            style={{
                              fontSize: 11,
                              color: "var(--text-muted)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {cmd.description}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            }

            return null;
          })
        )}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "5px 9px",
          borderTop: "1px solid var(--border-hairline)",
          background: "var(--bg-subtle)",
          fontSize: 11,
          color: "var(--text-muted)",
        }}
      >
        <span className="mono">↑↓ 选择 · ↵ 执行/插入 · Esc 关闭</span>
        <button
          type="button"
          data-testid="open-template-manager-btn"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          style={{ height: 22, padding: "0 7px", fontSize: 11, gap: 4 }}
          onMouseDown={(e) => {
            e.preventDefault();
            onOpenManager();
          }}
        >
          <Settings2 size={11.5} />
          <span>管理模板</span>
        </button>
      </div>
    </div>
  );
}

export interface TemplateVariablesDialogProps {
  template: PromptTemplateRecord | null;
  onClose: () => void;
  onInsert: (renderedText: string) => void;
}

export function TemplateVariablesDialog({
  template,
  onClose,
  onInsert,
}: TemplateVariablesDialogProps) {
  const ime = useImeCompositionGuard();
  const variables = useMemo(
    () => (template ? mergeTemplateVariables(template.variables, template.body) : []),
    [template],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const firstInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!template) return;
    const init: Record<string, string> = {};
    for (const v of mergeTemplateVariables(template.variables, template.body)) {
      init[v.name] = v.defaultValue ?? "";
    }
    setValues(init);
    if (typeof window !== "undefined") {
      window.requestAnimationFrame(() => firstInputRef.current?.focus());
    }
  }, [template]);

  const renderPreview = useMemo(() => {
    if (!template) return { rendered: "", missingRequired: [] as string[] };
    return renderPromptTemplate(template, values);
  }, [template, values]);

  const canInsert = renderPreview.missingRequired.length === 0;

  const handleSubmit = () => {
    if (!template || !canInsert) return;
    onInsert(renderPreview.rendered);
  };

  return (
    <Dialog.Root open={Boolean(template)} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="template-variables-dialog"
          style={{ maxWidth: 560, padding: 18, display: "flex", flexDirection: "column", gap: 14 }}
        >
          {template && (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                  <Sparkles size={15} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
                  <Dialog.Title style={{ margin: 0, fontSize: 14.5, fontWeight: 650 }}>
                    填充模板变量 · <span className="mono">/{template.name}</span>
                  </Dialog.Title>
                </div>
                <Dialog.Close asChild>
                  <button type="button" className="nous-icon-btn" aria-label="关闭变量弹窗">
                    <X size={14} />
                  </button>
                </Dialog.Close>
              </div>

              <Dialog.Description style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
                {template.title}
                {template.description ? ` — ${template.description}` : ""}
              </Dialog.Description>

              <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 240, overflowY: "auto" }}>
                {variables.map((v, idx) => (
                  <label key={v.name} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 12, fontWeight: 550, color: "var(--text-primary)", display: "flex", alignItems: "center", gap: 6 }}>
                      <span>{v.label || v.name}</span>
                      <code className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {`{{${v.name}}}`}
                      </code>
                      {v.required && (
                        <span style={{ fontSize: 10.5, color: "var(--status-danger)" }}>必填</span>
                      )}
                    </span>
                    <input
                      ref={idx === 0 ? firstInputRef : undefined}
                      type="text"
                      className="ui-input"
                      data-testid={`template-var-input-${v.name}`}
                      value={values[v.name] ?? ""}
                      onChange={(e) =>
                        setValues((prev) => ({ ...prev, [v.name]: e.target.value }))
                      }
                      placeholder={v.defaultValue ? `默认：${v.defaultValue}` : `请输入 ${v.label || v.name}...`}
                      {...ime.compositionProps}
                      onKeyDown={(e) => {
                        if (ime.isImeEnterOrComposing(e)) return;
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey || idx === variables.length - 1)) {
                          e.preventDefault();
                          handleSubmit();
                        }
                      }}
                    />
                  </label>
                ))}
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: "var(--text-muted)" }}>
                  实时预览
                </div>
                <pre
                  data-testid="template-variables-preview"
                  style={{
                    margin: 0,
                    padding: "9px 11px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12.5,
                    lineHeight: 1.55,
                    color: "var(--text-primary)",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    maxHeight: 170,
                    overflowY: "auto",
                    fontFamily: "inherit",
                  }}
                >
                  {renderPreview.rendered}
                </pre>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <span style={{ fontSize: 11.5, color: canInsert ? "var(--text-muted)" : "var(--status-danger)" }}>
                  {canInsert
                    ? "确认后将插入底部输入框并可继续编辑"
                    : `请填写必填变量：${renderPreview.missingRequired.join(", ")}`}
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button type="button" className="ui-btn ui-btn-sm" onClick={onClose}>
                    取消
                  </button>
                  <button
                    type="button"
                    data-testid="template-variables-insert-btn"
                    className="ui-btn ui-btn-primary ui-btn-sm"
                    disabled={!canInsert}
                    onClick={handleSubmit}
                  >
                    <Check size={13} />
                    <span>插入输入框</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
