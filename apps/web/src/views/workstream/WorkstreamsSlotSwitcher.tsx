import { Layers, Puzzle, ShieldAlert, Workflow } from "lucide-react";
import type { WorkstreamsTabSurfaceEntry } from "../../lib/plugin-store.js";
import "../../styles/plugins-craft3.css";

export interface WorkstreamsSlotSwitcherProps {
  activeView: "native" | "recipes" | { pluginId: string; surfaceId: string };
  surfaces: readonly WorkstreamsTabSurfaceEntry[];
  onSelectNative: () => void;
  onSelectRecipes?: () => void;
  onSelectPluginSurface: (pluginId: string, surfaceId: string) => void;
}

/**
 * Craft 3.0 horizontal-scrollable view switcher shared between the native Workstreams Board
 * and `workstreams.tab` Plugin Canvases so switching between Native Board, Recipes, and any
 * custom Plugin Canvas is always 1 click away.
 */
export function WorkstreamsSlotSwitcher({
  activeView,
  surfaces,
  onSelectNative,
  onSelectRecipes,
  onSelectPluginSurface,
}: WorkstreamsSlotSwitcherProps) {
  if (surfaces.length === 0 && activeView === "native") {
    return null;
  }

  return (
    <div
      className="nous-ws-slot-switcher-bar"
      data-testid="workstreams-slot-switcher"
      role="tablist"
      aria-label="需求视图切换"
    >
      <div className="nous-ws-slot-switcher-track">
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "native"}
          data-active={activeView === "native" ? "true" : "false"}
          data-testid="workstreams-slot-tab-native"
          className="nous-ws-slot-tab"
          onClick={onSelectNative}
        >
          <Layers size={13} />
          <span>需求看板</span>
        </button>

        {onSelectRecipes && (
          <button
            type="button"
            role="tab"
            aria-selected={activeView === "recipes"}
            data-active={activeView === "recipes" ? "true" : "false"}
            data-testid="workstreams-slot-tab-recipes"
            className="nous-ws-slot-tab"
            onClick={onSelectRecipes}
          >
            <Workflow size={13} />
            <span>自动化配方</span>
          </button>
        )}

        {surfaces.map((entry) => {
          const isActive =
            typeof activeView === "object" &&
            activeView.pluginId === entry.plugin.id &&
            activeView.surfaceId === entry.surface.id;
          const topBadge = entry.isEnabled ? entry.plugin.summaryBadges[0] : undefined;

          return (
            <button
              key={`${entry.plugin.id}:${entry.surface.id}`}
              type="button"
              role="tab"
              aria-selected={isActive}
              data-active={isActive ? "true" : "false"}
              data-testid={`workstreams-slot-tab-${entry.plugin.id}-${entry.surface.id}`}
              className="nous-ws-slot-tab"
              onClick={() => onSelectPluginSurface(entry.plugin.id, entry.surface.id)}
              title={`${entry.plugin.name} · ${entry.surface.title}`}
            >
              {entry.isPendingApproval ? (
                <ShieldAlert size={13} color="var(--status-warn)" />
              ) : (
                <Puzzle size={13} color={isActive ? "var(--accent-primary)" : undefined} />
              )}
              <span>{entry.surface.title}</span>
              {entry.isPendingApproval && (
                <span className="nous-ws-slot-tab-badge" data-tone="warn">
                  待审批
                </span>
              )}
              {entry.isDisabled && (
                <span className="nous-ws-slot-tab-badge" data-tone="neutral">
                  已禁用
                </span>
              )}
              {topBadge && (
                <span
                  className="nous-ws-slot-tab-badge"
                  data-tone={topBadge.tone ?? "neutral"}
                >
                  {topBadge.count !== undefined ? topBadge.count : topBadge.label}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
