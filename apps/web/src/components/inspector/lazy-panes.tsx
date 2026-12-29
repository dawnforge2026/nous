import { lazy } from "react";
import { Columns2 } from "lucide-react";

export const LazyInspectorDiffPane = lazy(() =>
  import("./InspectorDiffPane.js").then((m) => ({ default: m.InspectorDiffPane })),
);

export const LazyInspectorSidechatPane = lazy(() =>
  import("./InspectorSidechatPane.js").then((m) => ({ default: m.InspectorSidechatPane })),
);

export const LazyInspectorDeliverablesPane = lazy(() =>
  import("./InspectorDeliverablesPane.js").then((m) => ({ default: m.InspectorDeliverablesPane })),
);

export const LazyInspectorFilesPane = lazy(() =>
  import("./InspectorFilesPane.js").then((m) => ({ default: m.InspectorFilesPane })),
);

export const LazyInspectorCollaborationPanel = lazy(() =>
  import("./InspectorCollaborationPanel.js").then((m) => ({
    default: m.InspectorCollaborationPanel,
  })),
);

export function InspectorLazySkeleton() {
  return (
    <div
      data-testid="inspector-lazy-skeleton"
      style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}
    >
      <div className="nous-skeleton" style={{ height: 28, width: "100%" }} />
      <div className="nous-skeleton" style={{ height: 120, width: "100%" }} />
      <div className="nous-skeleton" style={{ height: 64, width: "86%" }} />
    </div>
  );
}

export function InspectorSplitPanePill({
  pane,
  sessionId,
  sessionTitle,
}: {
  pane: "primary" | "secondary";
  sessionId: string;
  sessionTitle: string;
}) {
  return (
    <div
      data-testid="inspector-split-pane-pill"
      data-pane={pane}
      data-session-id={sessionId}
      style={{
        padding: "4px 10px",
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-subtle)",
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 11.5,
        color: "var(--text-secondary)",
        flexShrink: 0,
        minWidth: 0,
      }}
    >
      <Columns2 size={11} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
      <span className="ui-badge ui-badge-accent" style={{ fontSize: 10.5, padding: "0 5px", flexShrink: 0 }}>
        {pane === "secondary" ? "右屏" : "左屏"}
      </span>
      <span
        title={sessionTitle}
        style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 500 }}
      >
        {sessionTitle}
      </span>
    </div>
  );
}
