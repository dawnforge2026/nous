import { useEffect, useRef, useState } from "react";
import { getInspectorPaneState, patchInspectorPaneState } from "../../lib/ui-prefs.js";
import type { InspectorTab } from "./helpers.js";

export type PreviewSubTab = "files" | "web";

/**
 * Manages per-session visited flags and preview sub-tab memory for `<RightInspector>`
 * with strict hydration fencing so switching `session A -> session B` NEVER writes
 * session A's stale local state into session B's `ui-prefs`.
 */
export function useRightInspectorPanePrefs(
  sessionId: string | null,
  normalizedPropTab: Exclude<InspectorTab, "terminal">,
  effectiveActiveTab: InspectorTab,
) {
  const initialSaved = getInspectorPaneState(sessionId);
  const [hydratedSessionId, setHydratedSessionId] = useState<string | null>(sessionId);
  const [lastPreviewSubTab, setLastPreviewSubTab] = useState<PreviewSubTab>(() =>
    normalizedPropTab === "web" ? "web" : (initialSaved?.lastPreviewSubTab ?? "files"),
  );
  const [visitedDiff, setVisitedDiff] = useState(
    () => effectiveActiveTab === "diff" || Boolean(initialSaved?.visitedDiff),
  );
  const [visitedFiles, setVisitedFiles] = useState(
    () => effectiveActiveTab === "files" || Boolean(initialSaved?.visitedFiles),
  );
  const [visitedSidechat, setVisitedSidechat] = useState(
    () => effectiveActiveTab === "sidechat" || Boolean(initialSaved?.visitedSidechat),
  );
  const [visitedDeliverables, setVisitedDeliverables] = useState(
    () => effectiveActiveTab === "deliverables" || Boolean(initialSaved?.visitedDeliverables),
  );

  const effectiveActiveTabRef = useRef<InspectorTab>(effectiveActiveTab);
  effectiveActiveTabRef.current = effectiveActiveTab;

  useEffect(() => {
    if (hydratedSessionId === sessionId) return;
    const saved = getInspectorPaneState(sessionId);
    const curTab = effectiveActiveTabRef.current;
    setLastPreviewSubTab(
      curTab === "web"
        ? "web"
        : curTab === "files"
          ? "files"
          : (saved?.lastPreviewSubTab ?? "files"),
    );
    setVisitedDiff(curTab === "diff" || Boolean(saved?.visitedDiff));
    setVisitedFiles(curTab === "files" || Boolean(saved?.visitedFiles));
    setVisitedSidechat(curTab === "sidechat" || Boolean(saved?.visitedSidechat));
    setVisitedDeliverables(curTab === "deliverables" || Boolean(saved?.visitedDeliverables));
    setHydratedSessionId(sessionId);
  }, [sessionId, hydratedSessionId]);

  useEffect(() => {
    if (effectiveActiveTab === "diff") setVisitedDiff(true);
    if (effectiveActiveTab === "sidechat") setVisitedSidechat(true);
    if (effectiveActiveTab === "deliverables") setVisitedDeliverables(true);
    if (effectiveActiveTab === "files" || effectiveActiveTab === "web") {
      setLastPreviewSubTab(effectiveActiveTab);
      if (effectiveActiveTab === "files") setVisitedFiles(true);
    }
  }, [effectiveActiveTab]);

  useEffect(() => {
    if (hydratedSessionId !== sessionId) return;
    patchInspectorPaneState(sessionId, {
      lastPreviewSubTab,
      visitedDiff,
      visitedFiles,
      visitedSidechat,
      visitedDeliverables,
    });
  }, [sessionId, hydratedSessionId, lastPreviewSubTab, visitedDiff, visitedFiles, visitedSidechat, visitedDeliverables]);

  return {
    lastPreviewSubTab,
    setLastPreviewSubTab,
    visitedDiff,
    visitedFiles,
    visitedSidechat,
    visitedDeliverables,
  };
}
