import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Maximize2, Puzzle } from "lucide-react";
import type { PluginSummaryItem } from "../lib/api.js";
import { getHomeWidgetSurfaces, useHubPlugins } from "../lib/plugin-store.js";
import { PluginCanvasHost } from "./PluginCanvasHost.js";
import "../styles/plugins-craft3.css";

export interface PluginHomeWidgetsSectionProps {
  hubUrl: string;
  pluginsOverride?: readonly PluginSummaryItem[];
  onOpenWorkstream?: (workstreamId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
  onNavigateNeedsYou?: () => void;
  onRefreshWorkstreams?: () => void | Promise<unknown>;
  onRefreshSessions?: () => void | Promise<unknown>;
}

/**
 * Collapsible Craft 3.0 `home.widget` plugin section rendered inside `NeedsYouView`.
 * Discovers enabled plugins declaring `slot: "home.widget"` ordered by `defaultOrder`,
 * `plugin.id`, `surface.id`. Returns `null` when zero enabled widgets exist.
 */
export function PluginHomeWidgetsSection({
  hubUrl,
  pluginsOverride,
  onOpenWorkstream,
  onOpenSession,
  onOpenPluginSurface,
  onNavigateNeedsYou,
  onRefreshWorkstreams,
  onRefreshSessions,
}: PluginHomeWidgetsSectionProps) {
  const store = useHubPlugins(hubUrl, pluginsOverride);
  const widgets = useMemo(() => getHomeWidgetSurfaces(store.plugins), [store.plugins]);
  const [collapsedByKey, setCollapsedByKey] = useState<Record<string, boolean>>({});

  if (widgets.length === 0) return null;

  return (
    <section
      data-testid="home-widgets-section"
      className="nous-home-widgets-section"
      aria-label="插件小组件"
    >
      <div className="nous-home-widgets-heading">
        <Puzzle size={13.5} color="var(--accent-primary)" />
        <span>插件小组件 ({widgets.length})</span>
      </div>

      {widgets.map(({ plugin, surface }) => {
        const key = `${plugin.id}:${surface.id}`;
        const collapsed = Boolean(collapsedByKey[key]);
        const badges = plugin.summaryBadges ?? [];

        return (
          <div
            key={key}
            className="nous-home-widget-card"
            data-testid={`home-widget-card-${plugin.id}-${surface.id}`}
            data-collapsed={collapsed ? "true" : "false"}
          >
            <div className="nous-home-widget-header">
              <div className="nous-home-widget-title-group">
                <Puzzle size={13.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
                <span className="nous-home-widget-title">{surface.title}</span>
                <span className="ui-badge" style={{ fontSize: 11, flexShrink: 0 }}>
                  {plugin.name}
                  {plugin.version ? ` v${plugin.version}` : ""}
                </span>
                {badges.length > 0 && (
                  <span className="nous-home-widget-badges">
                    {badges.map((badge, idx) => (
                      <span
                        key={`${badge.label}-${idx}`}
                        className="nous-ws-slot-tab-badge"
                        data-tone={badge.tone ?? "neutral"}
                        title={`${badge.label}: ${badge.count}`}
                      >
                        {badge.label} {badge.count}
                      </span>
                    ))}
                  </span>
                )}
              </div>

              <div className="nous-home-widget-actions">
                {onOpenPluginSurface && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid={`home-widget-open-full-${plugin.id}-${surface.id}`}
                    onClick={() => onOpenPluginSurface(plugin.id, surface.id, "home.widget")}
                    title="打开全屏画布"
                  >
                    <Maximize2 size={12} />
                    <span>Open Full Canvas</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  data-testid={`home-widget-toggle-${plugin.id}-${surface.id}`}
                  aria-expanded={!collapsed}
                  onClick={() =>
                    setCollapsedByKey((prev) => ({ ...prev, [key]: !prev[key] }))
                  }
                  title={collapsed ? "展开小组件" : "收起小组件"}
                >
                  {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                  <span>{collapsed ? "展开" : "收起"}</span>
                </button>
              </div>
            </div>

            <div
              className="nous-home-widget-body"
              data-collapsed={collapsed ? "true" : "false"}
              aria-hidden={collapsed || undefined}
            >
              <PluginCanvasHost
                hubUrl={hubUrl}
                pluginId={plugin.id}
                surfaceId={surface.id}
                slot="home.widget"
                compactChrome
                hideHeader
                pluginsOverride={pluginsOverride}
                onOpenWorkstream={onOpenWorkstream}
                onOpenSession={onOpenSession}
                onNavigateNeedsYou={onNavigateNeedsYou}
                onRefreshWorkstreams={onRefreshWorkstreams}
                onRefreshSessions={onRefreshSessions}
              />
            </div>
          </div>
        );
      })}
    </section>
  );
}
