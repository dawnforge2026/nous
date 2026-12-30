import { createContext, useContext, type ReactElement, type ReactNode } from "react";
import * as RadixTooltip from "@radix-ui/react-tooltip";

const TooltipProviderMountedContext = createContext(false);

export interface NousTooltipProviderProps {
  children: ReactNode;
  delayDuration?: number;
  skipDelayDuration?: number;
}

/**
 * Global Radix Tooltip provider (delayDuration = 220ms by default).
 * Mounted once near App root; standalone components using `<Tooltip>` outside
 * `<App>` (e.g. unit tests) automatically wrap themselves safely.
 */
export function NousTooltipProvider({
  children,
  delayDuration = 220,
  skipDelayDuration = 120,
}: NousTooltipProviderProps) {
  return (
    <TooltipProviderMountedContext.Provider value={true}>
      <RadixTooltip.Provider
        delayDuration={delayDuration}
        skipDelayDuration={skipDelayDuration}
      >
        {children}
      </RadixTooltip.Provider>
    </TooltipProviderMountedContext.Provider>
  );
}

export interface TooltipProps {
  content: ReactNode;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  delayDuration?: number;
  disabled?: boolean;
  children: ReactElement;
}

export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  align = "center",
  sideOffset = 6,
  delayDuration = 220,
  disabled = false,
  children,
}: TooltipProps) {
  const hasGlobalProvider = useContext(TooltipProviderMountedContext);

  if (disabled || content === null || content === undefined || content === false || content === "") {
    return children;
  }

  const body = (
    <RadixTooltip.Root delayDuration={delayDuration}>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={10}
          className="nous-tooltip-content"
        >
          <span>{content}</span>
          {shortcut ? <kbd className="nous-tooltip-kbd">{shortcut}</kbd> : null}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );

  if (hasGlobalProvider) {
    return body;
  }

  return (
    <RadixTooltip.Provider delayDuration={delayDuration} skipDelayDuration={120}>
      {body}
    </RadixTooltip.Provider>
  );
}
