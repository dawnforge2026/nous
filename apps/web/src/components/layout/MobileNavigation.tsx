import { useEffect, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Bot,
  ChevronRight,
  Globe,
  Inbox,
  Layers,
  Menu,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PanelRight,
  Plus,
  Search,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import {
  getSessionDisplayTitle,
  type BotSummary,
  type ProjectSummary,
  type ResolvedTheme,
  type SessionSummary,
  type WorkstreamSummary,
} from "../../lib/api.js";
import type { MainRoute } from "../../lib/app-routing.js";
import { getSessionDerivedStateMeta, resolveEffectiveDerivedState } from "../../lib/rollover-chains.js";

/**
 * Detects an active OS software keyboard on mobile viewports by comparing
 * `window.visualViewport.height` against `window.innerHeight` (threshold > 120px)
 * or an explicit `data-virtual-keyboard="open"` attribute for deterministic tests.
 */
export function useVirtualKeyboardOpen(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setKeyboardOpen(false);
      return undefined;
    }

    const compute = () => {
      if (document.documentElement.dataset.virtualKeyboard === "open") {
        setKeyboardOpen(true);
        return;
      }
      const vv = window.visualViewport;
      if (!vv) {
        setKeyboardOpen(false);
        return;
      }
      const delta = window.innerHeight - vv.height;
      setKeyboardOpen(delta > 120);
    };

    compute();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", compute);
    window.addEventListener("resize", compute);
    return () => {
      vv?.removeEventListener("resize", compute);
      window.removeEventListener("resize", compute);
    };
  }, [enabled]);

  return keyboardOpen;
}

export interface MobileUnifiedHeaderProps {
  route: MainRoute;
  activeSession: SessionSummary | null;
  activeWorkstream: WorkstreamSummary | null;
  activeBot: BotSummary | null;
  activeProject: ProjectSummary | null;
  activePluginSurfaceTitle?: string | null;
  resolvedTheme: ResolvedTheme;
  wsConnected: boolean;
  inspectorOpen: boolean;
  onOpenDrawer: () => void;
  onNavigateBack: () => void;
  onOpenSearch: () => void;
  onToggleInspector?: () => void;
  onCreateWorkstream: () => void;
  onToggleTheme: () => void;
}

export function resolveMobileHeaderMeta(params: {
  route: MainRoute;
  activeSession: SessionSummary | null;
  activeWorkstream: WorkstreamSummary | null;
  activeBot: BotSummary | null;
  activeProject: ProjectSummary | null;
  activePluginSurfaceTitle?: string | null;
  wsConnected: boolean;
}): { title: string; dotClass: string; dotLabel: string; showBack: boolean } {
  const {
    route,
    activeSession,
    activeWorkstream,
    activeBot,
    activeProject,
    activePluginSurfaceTitle,
    wsConnected,
  } = params;
  const connDot = wsConnected ? "online" : "offline";
  const connLabel = wsConnected ? "Hub 已连接" : "Hub 重连中";

  switch (route.kind) {
    case "session": {
      if (activeSession) {
        const state = resolveEffectiveDerivedState(activeSession);
        const meta = getSessionDerivedStateMeta(state);
        return {
          title: getSessionDisplayTitle(activeSession, activeBot?.name),
          dotClass: state === "idle" ? connDot : meta.dotClass,
          dotLabel: state === "idle" ? connLabel : meta.label,
          showBack: false,
        };
      }
      return { title: "会话", dotClass: connDot, dotLabel: connLabel, showBack: false };
    }
    case "inbox":
      return { title: "待处理", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "workstreams":
      return { title: "需求", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "workstream":
      return {
        title: activeWorkstream?.title || "需求详情",
        dotClass: connDot,
        dotLabel: connLabel,
        showBack: true,
      };
    case "room":
      return {
        title: "协作室",
        dotClass: connDot,
        dotLabel: connLabel,
        showBack: false,
      };
    case "bot":
      return {
        title: activeBot?.name || "Bot 管理",
        dotClass: connDot,
        dotLabel: connLabel,
        showBack: false,
      };
    case "project":
      return {
        title: activeProject?.name || "项目仓库",
        dotClass: connDot,
        dotLabel: connLabel,
        showBack: false,
      };
    case "nodes":
      return { title: "节点与设备", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "cua":
      return { title: "桌面接管", dotClass: connDot, dotLabel: connLabel, showBack: true };
    case "browser":
      return { title: "浏览器接管", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "observatory":
      return { title: "观测台", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "settings":
      return { title: "设置", dotClass: connDot, dotLabel: connLabel, showBack: false };
    case "plugin":
      return {
        title: activePluginSurfaceTitle || route.surfaceId || "插件视图",
        dotClass: connDot,
        dotLabel: connLabel,
        showBack: false,
      };
    default:
      return { title: "Nous", dotClass: connDot, dotLabel: connLabel, showBack: false };
  }
}

export function MobileUnifiedHeader({
  route,
  activeSession,
  activeWorkstream,
  activeBot,
  activeProject,
  activePluginSurfaceTitle,
  resolvedTheme,
  wsConnected,
  inspectorOpen,
  onOpenDrawer,
  onNavigateBack,
  onOpenSearch,
  onToggleInspector,
  onCreateWorkstream,
  onToggleTheme,
}: MobileUnifiedHeaderProps) {
  const headerMeta = resolveMobileHeaderMeta({
    route,
    activeSession,
    activeWorkstream,
    activeBot,
    activeProject,
    activePluginSurfaceTitle,
    wsConnected,
  });

  return (
    <header
      className="nous-mobile-unified-header"
      data-testid="mobile-unified-header"
      data-route-kind={route.kind}
    >
      <button
        type="button"
        data-testid="mobile-header-menu-btn"
        className="nous-mobile-header-btn"
        onClick={headerMeta.showBack ? onNavigateBack : onOpenDrawer}
        aria-label={headerMeta.showBack ? "返回上一页" : "打开侧边栏"}
      >
        {headerMeta.showBack ? <ArrowLeft size={20} /> : <Menu size={20} />}
      </button>

      <div className="nous-mobile-header-center">
        <span
          className={`status-dot ${headerMeta.dotClass}`}
          style={{ width: 8, height: 8, flexShrink: 0 }}
          title={headerMeta.dotLabel}
          aria-label={headerMeta.dotLabel}
        />
        <span className="nous-mobile-header-title" data-testid="mobile-header-title">
          {headerMeta.title}
        </span>
      </div>

      <div className="nous-mobile-header-actions">
        <button
          type="button"
          data-testid="mobile-header-search-btn"
          className="nous-mobile-header-btn"
          onClick={onOpenSearch}
          aria-label="搜索"
        >
          <Search size={18} />
        </button>

        {route.kind === "session" && activeSession && onToggleInspector ? (
          <button
            type="button"
            data-testid="mobile-header-inspector-btn"
            data-active={inspectorOpen ? "true" : "false"}
            className="nous-mobile-header-btn"
            onClick={onToggleInspector}
            aria-label={inspectorOpen ? "收起右侧工作区" : "查看速览"}
          >
            <PanelRight size={18} />
          </button>
        ) : route.kind === "workstreams" ? (
          <button
            type="button"
            data-testid="mobile-header-create-ws-btn"
            className="nous-mobile-header-btn"
            onClick={onCreateWorkstream}
            aria-label="新建需求"
          >
            <Plus size={19} />
          </button>
        ) : (
          <button
            type="button"
            data-testid="mobile-header-theme-btn"
            className="nous-mobile-header-btn"
            onClick={onToggleTheme}
            aria-label="切换主题"
          >
            {resolvedTheme === "light" ? <Moon size={18} /> : <Sun size={18} />}
          </button>
        )}
      </div>
    </header>
  );
}

export type MobilePrimaryTab = "chats" | "inbox" | "workstreams" | "more";

export function resolveActiveMobileTab(route: MainRoute, moreSheetOpen: boolean): MobilePrimaryTab {
  if (moreSheetOpen) return "more";
  if (route.kind === "session") return "chats";
  if (route.kind === "inbox") return "inbox";
  if (
    route.kind === "workstreams" ||
    route.kind === "workstream" ||
    (route.kind === "plugin" && route.slot === "workstreams.tab")
  ) {
    return "workstreams";
  }
  return "more";
}

export interface MobileBottomNavProps {
  route: MainRoute;
  inboxBadgeCount: number;
  workstreamAttentionCount: number;
  moreSheetOpen: boolean;
  keyboardOpen: boolean;
  onSelectChats: () => void;
  onSelectInbox: () => void;
  onSelectWorkstreams: () => void;
  onToggleMore: () => void;
}

export function MobileBottomNav({
  route,
  inboxBadgeCount,
  workstreamAttentionCount,
  moreSheetOpen,
  keyboardOpen,
  onSelectChats,
  onSelectInbox,
  onSelectWorkstreams,
  onToggleMore,
}: MobileBottomNavProps) {
  const activeTab = resolveActiveMobileTab(route, moreSheetOpen);
  const badgeText = inboxBadgeCount > 99 ? "99+" : String(inboxBadgeCount);

  return (
    <nav
      className="nous-mobile-bottom-nav"
      data-testid="mobile-bottom-nav"
      data-keyboard-open={keyboardOpen ? "true" : "false"}
      aria-label="移动端主导航"
    >
      <button
        type="button"
        data-testid="mobile-tab-chats"
        data-active={activeTab === "chats" ? "true" : "false"}
        aria-current={activeTab === "chats" ? "page" : undefined}
        className="nous-mobile-tab-btn"
        onClick={onSelectChats}
      >
        <span className="nous-mobile-tab-icon-wrap">
          <MessageSquare size={20} />
        </span>
        <span>会话</span>
      </button>

      <button
        type="button"
        data-testid="mobile-tab-inbox"
        data-active={activeTab === "inbox" ? "true" : "false"}
        aria-current={activeTab === "inbox" ? "page" : undefined}
        className="nous-mobile-tab-btn"
        onClick={onSelectInbox}
      >
        <span className="nous-mobile-tab-icon-wrap">
          <Inbox size={20} />
          {inboxBadgeCount > 0 && (
            <span className="nous-mobile-tab-badge" data-testid="mobile-tab-inbox-badge">
              {badgeText}
            </span>
          )}
        </span>
        <span>待处理</span>
      </button>

      <button
        type="button"
        data-testid="mobile-tab-workstreams"
        data-active={activeTab === "workstreams" ? "true" : "false"}
        aria-current={activeTab === "workstreams" ? "page" : undefined}
        className="nous-mobile-tab-btn"
        onClick={onSelectWorkstreams}
      >
        <span className="nous-mobile-tab-icon-wrap">
          <Layers size={20} />
          {workstreamAttentionCount > 0 && (
            <span className="nous-mobile-tab-dot" aria-label="需求有待关注项" />
          )}
        </span>
        <span>需求</span>
      </button>

      <button
        type="button"
        data-testid="mobile-tab-more"
        data-active={activeTab === "more" ? "true" : "false"}
        aria-expanded={moreSheetOpen}
        className="nous-mobile-tab-btn"
        onClick={onToggleMore}
      >
        <span className="nous-mobile-tab-icon-wrap">
          <MoreHorizontal size={20} />
        </span>
        <span>更多</span>
      </button>
    </nav>
  );
}

export interface MobileMoreSheetProps {
  open: boolean;
  route: MainRoute;
  bots: BotSummary[];
  resolvedTheme: ResolvedTheme;
  onClose: () => void;
  onNavigate: (next: MainRoute) => void;
  onOpenCreateBot: () => void;
  onOpenDrawer: () => void;
  onToggleTheme: () => void;
}

export function MobileMoreSheet({
  open,
  route,
  bots,
  resolvedTheme,
  onClose,
  onNavigate,
  onOpenCreateBot,
  onOpenDrawer,
  onToggleTheme,
}: MobileMoreSheetProps) {
  if (!open) return null;

  const firstBot = bots[0] ?? null;

  return (
    <div
      className="nous-mobile-more-backdrop"
      data-testid="mobile-more-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="nous-mobile-more-sheet"
        data-testid="mobile-more-sheet"
        role="dialog"
        aria-label="更多导航"
      >
        <div className="nous-mobile-more-handle" aria-hidden="true" />

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-bots"
          data-active={route.kind === "bot" ? "true" : "false"}
          onClick={() => {
            onClose();
            if (firstBot) {
              onNavigate({ kind: "bot", botId: firstBot.id, subTab: "chats" });
            } else {
              onOpenCreateBot();
            }
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Bot size={18} color="var(--accent-primary)" />
            <span>Bots 与知识库{bots.length > 0 ? ` (${bots.length})` : ""}</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-nodes"
          data-active={route.kind === "nodes" || route.kind === "cua" ? "true" : "false"}
          onClick={() => {
            onClose();
            onNavigate({ kind: "nodes" });
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Server size={18} color="var(--text-secondary)" />
            <span>节点与设备</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-browser"
          data-active={route.kind === "browser" ? "true" : "false"}
          onClick={() => {
            onClose();
            onNavigate({ kind: "browser" });
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Globe size={18} color="var(--text-secondary)" />
            <span>浏览器接管</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-observatory"
          data-active={route.kind === "observatory" ? "true" : "false"}
          onClick={() => {
            onClose();
            onNavigate({ kind: "observatory" });
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Activity size={18} color="var(--text-secondary)" />
            <span>观测台</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-settings"
          data-active={route.kind === "settings" ? "true" : "false"}
          onClick={() => {
            onClose();
            onNavigate({ kind: "settings" });
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Settings size={18} color="var(--text-secondary)" />
            <span>设置与连接</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <div style={{ height: 1, background: "var(--border-hairline)", margin: "2px 4px" }} />

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-drawer"
          onClick={() => {
            onClose();
            onOpenDrawer();
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            <Menu size={18} color="var(--text-secondary)" />
            <span>全部会话与 Hub 切换</span>
          </span>
          <ChevronRight size={16} color="var(--text-faint)" />
        </button>

        <button
          type="button"
          className="nous-mobile-more-row"
          data-testid="mobile-more-theme"
          onClick={() => {
            onToggleTheme();
            onClose();
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
            {resolvedTheme === "light" ? (
              <Moon size={18} color="var(--text-secondary)" />
            ) : (
              <Sun size={18} color="var(--text-secondary)" />
            )}
            <span>{resolvedTheme === "light" ? "切换深色外观" : "切换浅色外观"}</span>
          </span>
        </button>
      </div>
    </div>
  );
}
