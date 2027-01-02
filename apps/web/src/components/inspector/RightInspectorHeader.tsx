import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Check,
  Clock,
  FolderOpen,
  GitCompare,
  Globe,
  Info,
  Maximize2,
  MessagesSquare,
  Minimize2,
  MoreHorizontal,
  Package,
  Puzzle,
  Sparkles,
  X,
} from "lucide-react";
import type { PluginSlotSurfaceEntry } from "../../lib/plugin-store.js";
import { Tooltip } from "../ui/Tooltip.js";
import { makeInspectorPluginTabId, type InspectorTab } from "./helpers.js";

type PrimaryInspectorTab = "files" | "web" | "diff" | "sidechat" | "deliverables";

export interface RightInspectorHeaderProps {
  effectiveActiveTab: InspectorTab;
  topBarLeftInset: number;
  dragRegionProps: Record<string, unknown>;
  maximized: boolean;
  onToggleMaximize: () => void;
  onClose: () => void;
  onSelectTab: (tab: InspectorTab) => void;
  sidechatOpenCount: number;
  sidechatStreamingCount: number;
  deliverablesCount: number;
  compactCollabCount: number;
  pendingWakeupsCount: number;
  pluginTabs?: readonly PluginSlotSurfaceEntry[];
}

export function RightInspectorHeader({
  effectiveActiveTab,
  topBarLeftInset,
  dragRegionProps,
  maximized,
  onToggleMaximize,
  onClose,
  onSelectTab,
  sidechatOpenCount,
  sidechatStreamingCount,
  deliverablesCount,
  compactCollabCount,
  pendingWakeupsCount,
  pluginTabs = [],
}: RightInspectorHeaderProps) {
  const isSecondaryTabActive =
    effectiveActiveTab === "child" ||
    effectiveActiveTab === "schedule" ||
    effectiveActiveTab === "info";
  const hasSecondaryActivity = compactCollabCount > 0 || pendingWakeupsCount > 0;

  const primaryTabs: Array<{
    id: PrimaryInspectorTab;
    label: string;
    icon: typeof GitCompare;
    active: boolean;
    badgeCount?: number;
    hasDot?: boolean;
    onClick: () => void;
  }> = [
    {
      id: "files",
      label: "文件",
      icon: FolderOpen,
      active: effectiveActiveTab === "files",
      onClick: () => onSelectTab("files"),
    },
    {
      id: "web",
      label: "网页",
      icon: Globe,
      active: effectiveActiveTab === "web",
      onClick: () => onSelectTab("web"),
    },
    {
      id: "diff",
      label: "变更",
      icon: GitCompare,
      active: effectiveActiveTab === "diff",
      onClick: () => onSelectTab("diff"),
    },
    {
      id: "sidechat",
      label: "旁聊",
      icon: MessagesSquare,
      active: effectiveActiveTab === "sidechat",
      badgeCount: sidechatOpenCount > 0 ? sidechatOpenCount : undefined,
      hasDot: sidechatStreamingCount > 0,
      onClick: () => onSelectTab("sidechat"),
    },
    {
      id: "deliverables",
      label: "产物",
      icon: Package,
      active: effectiveActiveTab === "deliverables",
      badgeCount: deliverablesCount > 0 ? deliverablesCount : undefined,
      onClick: () => onSelectTab("deliverables"),
    },
  ];

  const secondaryTabs: Array<{
    id: "child" | "schedule" | "info";
    testId: string;
    label: string;
    icon: typeof Sparkles;
    active: boolean;
    badgeCount?: number;
  }> = [
    {
      id: "child",
      testId: "inspector-tab-child",
      label: "协作",
      icon: Sparkles,
      active: effectiveActiveTab === "child",
      badgeCount: compactCollabCount > 0 ? compactCollabCount : undefined,
    },
    {
      id: "schedule",
      testId: "inspector-tab-schedule",
      label: "定时",
      icon: Clock,
      active: effectiveActiveTab === "schedule",
      badgeCount: pendingWakeupsCount > 0 ? pendingWakeupsCount : undefined,
    },
    {
      id: "info",
      testId: "inspector-info-toggle",
      label: "会话信息",
      icon: Info,
      active: effectiveActiveTab === "info",
    },
  ];

  const activeSecondaryLabel =
    effectiveActiveTab === "child"
      ? "协作"
      : effectiveActiveTab === "schedule"
        ? "定时"
        : effectiveActiveTab === "info"
          ? "会话信息"
          : null;

  return (
    <div
      data-testid="inspector-header"
      className="nous-topbar v2-inspector-header v2-inspector-header-fit"
      {...dragRegionProps}
      style={{ paddingLeft: Math.max(6, topBarLeftInset) }}
    >
      <div
        role="tablist"
        aria-label="右侧检视器标签页"
        data-testid="inspector-tablist"
        className="v2-inspector-tablist v2-inspector-tablist-fit"
      >
        {primaryTabs.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              data-testid={`inspector-tab-${item.id}`}
              aria-selected={item.active}
              data-active={item.active ? "true" : "false"}
              className="v2-inspector-tab v2-inspector-tab-fit"
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                item.onClick();
              }}
            >
              <Icon size={12} className="v2-inspector-tab-icon" style={{ flexShrink: 0 }} />
              <span className="v2-inspector-tab-label">{item.label}</span>
              {item.badgeCount !== undefined ? (
                <span className="v2-inspector-tab-badge">{item.badgeCount}</span>
              ) : item.hasDot ? (
                <span className="v2-inspector-tab-dot" aria-hidden="true" />
              ) : null}
            </button>
          );
        })}
        {pluginTabs.map((entry) => {
          const tabId = makeInspectorPluginTabId(entry.plugin.id, entry.surface.id);
          const active = effectiveActiveTab === tabId;
          return (
            <button
              key={tabId}
              type="button"
              role="tab"
              data-testid={`inspector-tab-plugin-${entry.plugin.id}-${entry.surface.id}`}
              aria-selected={active}
              data-active={active ? "true" : "false"}
              className="v2-inspector-tab v2-inspector-tab-fit"
              title={`${entry.plugin.name} · ${entry.surface.title}`}
              onClick={(e) => {
                if (e.detail > 0) e.currentTarget.blur();
                onSelectTab(tabId);
              }}
            >
              <Puzzle size={12} className="v2-inspector-tab-icon" style={{ flexShrink: 0 }} />
              <span className="v2-inspector-tab-label">{entry.surface.title}</span>
            </button>
          );
        })}
      </div>

      <div className="v2-inspector-actions v2-inspector-actions-fit">
        <DropdownMenu.Root>
          <Tooltip
            content={
              activeSecondaryLabel
                ? `更多面板（当前：${activeSecondaryLabel}）`
                : "更多面板（协作 · 定时 · 会话信息）"
            }
          >
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                data-testid="inspector-more-tabs-trigger"
                data-active={isSecondaryTabActive ? "true" : "false"}
                className={`ui-btn ui-btn-ghost ui-btn-xs ${isSecondaryTabActive ? "ui-btn-selected" : ""}`}
                aria-label="更多面板（协作、定时、会话信息）"
                style={{ position: "relative" }}
              >
                <MoreHorizontal size={14} />
                {!isSecondaryTabActive && hasSecondaryActivity && (
                  <span className="v2-inspector-more-dot" aria-hidden="true" />
                )}
              </button>
            </DropdownMenu.Trigger>
          </Tooltip>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={6}
              data-testid="inspector-more-tabs-menu"
              className="radix-menu"
              style={{
                zIndex: 90,
                minWidth: 168,
                padding: 4,
                display: "flex",
                flexDirection: "column",
                gap: 2,
              }}
            >
              {secondaryTabs.map((sec) => {
                const SecIcon = sec.icon;
                return (
                  <DropdownMenu.Item
                    key={sec.id}
                    data-testid={sec.testId}
                    data-active={sec.active ? "true" : "false"}
                    onSelect={() => onSelectTab(sec.id)}
                    className={`radix-menu-item ${sec.active ? "ui-btn-selected" : ""}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "6px 8px",
                      borderRadius: "var(--radius-sm)",
                      fontSize: 12,
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <SecIcon size={13} style={{ flexShrink: 0 }} />
                      <span>{sec.label}</span>
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                      {sec.badgeCount !== undefined && (
                        <span className="v2-inspector-tab-badge">{sec.badgeCount}</span>
                      )}
                      {sec.active && <Check size={12} style={{ color: "var(--accent-primary)" }} />}
                    </span>
                  </DropdownMenu.Item>
                );
              })}
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>

        <Tooltip content={maximized ? "还原抽屉宽度" : "全屏展开"}>
          <button
            type="button"
            data-testid="inspector-maximize-btn"
            className={`ui-btn ui-btn-ghost ui-btn-xs ${maximized ? "ui-btn-selected" : ""}`}
            onClick={onToggleMaximize}
            aria-label={maximized ? "还原抽屉宽度" : "全屏展开"}
          >
            {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        </Tooltip>
        <Tooltip content="收起右侧抽屉" shortcut="⌘.">
          <button
            type="button"
            data-testid="inspector-close-btn"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            onClick={onClose}
            aria-label="收起右侧抽屉"
          >
            <X size={14} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
