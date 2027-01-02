import * as Tabs from "@radix-ui/react-tabs";
import {
  Archive,
  FileText,
  GitBranch,
  MessageSquare,
  Puzzle,
  Sparkles,
  Workflow,
} from "lucide-react";
import { PluginCanvasHost } from "../../components/PluginCanvasHost.js";
import type { PluginSlotSurfaceEntry } from "../../lib/plugin-store.js";
import type { WorkstreamSubTab } from "./helpers.js";

export type WorkstreamPluginSubtabValue = `plugin:${string}:${string}`;
export type WorkstreamActiveTab = WorkstreamSubTab | WorkstreamPluginSubtabValue;

const BUILTIN_WORKSTREAM_SUBTABS = new Set<string>([
  "brief",
  "sessions",
  "recipes",
  "trace",
  "worktrees",
  "archive",
]);

export function isBuiltInWorkstreamSubTab(value: string): value is WorkstreamSubTab {
  return BUILTIN_WORKSTREAM_SUBTABS.has(value);
}

export function formatWorkstreamPluginSubtabId(
  pluginId: string,
  surfaceId: string,
): WorkstreamPluginSubtabValue {
  return `plugin:${pluginId}:${surfaceId}`;
}

export function parseWorkstreamPluginSubtabId(
  value: string,
): { pluginId: string; surfaceId: string } | null {
  if (!value.startsWith("plugin:")) return null;
  const rest = value.slice("plugin:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep >= rest.length - 1) return null;
  return {
    pluginId: rest.slice(0, sep),
    surfaceId: rest.slice(sep + 1),
  };
}

export interface WorkstreamSubtabsBarProps {
  activeTab: WorkstreamActiveTab;
  docsCount: number;
  logicalSessionCount: number;
  worktreesCount: number;
  isArchived: boolean;
  pluginSurfaces: readonly PluginSlotSurfaceEntry[];
  onSelectTab: (next: WorkstreamActiveTab) => void;
}

export function WorkstreamSubtabsBar({
  activeTab,
  docsCount,
  logicalSessionCount,
  worktreesCount,
  isArchived,
  pluginSurfaces,
  onSelectTab,
}: WorkstreamSubtabsBarProps) {
  const builtInTabs = [
    { id: "brief" as const, label: `背景与文档 (${docsCount})`, icon: FileText },
    { id: "sessions" as const, label: `阶段会话 (${logicalSessionCount})`, icon: MessageSquare },
    { id: "recipes" as const, label: "自动化配方 (Recipes)", icon: Workflow },
    { id: "trace" as const, label: "协作与成本", icon: Sparkles },
    { id: "worktrees" as const, label: `跨仓 Worktrees (${worktreesCount})`, icon: GitBranch },
    { id: "archive" as const, label: isArchived ? "归档快照与恢复" : "结项归档", icon: Archive },
  ];

  return (
    <div
      className="nous-scroll-tabs-wrap"
      style={{
        padding: "0 16px",
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-canvas)",
        flexShrink: 0,
      }}
    >
      <Tabs.Root
        value={activeTab}
        activationMode="manual"
        onValueChange={(v) => onSelectTab(v as WorkstreamActiveTab)}
      >
        <Tabs.List className="nous-scroll-tabs">
          {builtInTabs.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <Tabs.Trigger
                key={item.id}
                value={item.id}
                className="nous-touch-target"
                style={{
                  border: "none",
                  borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                  background: "transparent",
                  padding: "9px 12px 10px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                  fontWeight: active ? 600 : 500,
                  color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                <Icon size={14} />
                <span>{item.label}</span>
              </Tabs.Trigger>
            );
          })}

          {pluginSurfaces.map((entry) => {
            const tabVal = formatWorkstreamPluginSubtabId(entry.plugin.id, entry.surface.id);
            const active = activeTab === tabVal;
            const topBadge = entry.plugin.summaryBadges[0];
            return (
              <Tabs.Trigger
                key={tabVal}
                value={tabVal}
                data-testid={`workstream-plugin-subtab-${entry.plugin.id}-${entry.surface.id}`}
                data-active={active ? "true" : "false"}
                className="nous-touch-target"
                title={`${entry.plugin.name} · ${entry.surface.title}`}
                style={{
                  border: "none",
                  borderBottom: `2px solid ${active ? "var(--accent-primary)" : "transparent"}`,
                  background: "transparent",
                  padding: "9px 12px 10px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 13,
                  fontWeight: active ? 600 : 500,
                  color: active ? "var(--accent-primary)" : "var(--text-secondary)",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                <Puzzle size={13.5} />
                <span>{entry.surface.title}</span>
                {topBadge && (
                  <span
                    className="nous-ws-slot-tab-badge"
                    data-tone={topBadge.tone ?? "neutral"}
                  >
                    {topBadge.count !== undefined ? topBadge.count : topBadge.label}
                  </span>
                )}
              </Tabs.Trigger>
            );
          })}
        </Tabs.List>
      </Tabs.Root>
    </div>
  );
}

export function WorkstreamPluginSubtabStage({
  hubUrl,
  entry,
  workstreamId,
  pluginsOverride,
  onOpenSession,
  onRefreshWorkstreams,
}: {
  hubUrl: string;
  entry: PluginSlotSurfaceEntry;
  workstreamId: string;
  pluginsOverride?: readonly import("../../lib/api.js").PluginSummaryItem[];
  onOpenSession: (sessionId: string) => void;
  onRefreshWorkstreams: () => void;
}) {
  return (
    <div
      data-testid="workstream-plugin-subtab-stage"
      style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}
    >
      <PluginCanvasHost
        key={`${entry.plugin.id}:${entry.surface.id}:${workstreamId}`}
        hubUrl={hubUrl}
        pluginId={entry.plugin.id}
        surfaceId={entry.surface.id}
        slot="workstream.subtab"
        compactChrome={true}
        workstreamId={workstreamId}
        pluginsOverride={pluginsOverride}
        onOpenSession={onOpenSession}
        onRefreshWorkstreams={onRefreshWorkstreams}
      />
    </div>
  );
}
