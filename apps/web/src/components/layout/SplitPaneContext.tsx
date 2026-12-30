import { createContext, useContext, type ReactNode } from "react";

export interface SplitPaneHeaderControls {
  pane: "secondary";
  focused: boolean;
  sessionId: string;
  onFocusPane: () => void;
  onSwapPanes: () => void;
  onPromoteToPrimary: () => void;
  onCloseSplit: () => void;
}

const SplitPaneControlsContext = createContext<SplitPaneHeaderControls | null>(null);

export function SplitPaneControlsProvider({
  value,
  children,
}: {
  value: SplitPaneHeaderControls | null;
  children: ReactNode;
}) {
  return (
    <SplitPaneControlsContext.Provider value={value}>
      {children}
    </SplitPaneControlsContext.Provider>
  );
}

export function useSplitPaneControls(): SplitPaneHeaderControls | null {
  return useContext(SplitPaneControlsContext);
}
