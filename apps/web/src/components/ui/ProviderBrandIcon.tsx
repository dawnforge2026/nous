import type { CSSProperties } from "react";

export type ProviderBrandKind = "agy" | "codex" | "claude" | "pi" | "generic";

/**
 * Maps an ACP provider ID or alias to its bespoke CLI brand mark kind.
 */
export function resolveProviderBrandKind(provider?: string | null): ProviderBrandKind {
  const norm = (provider ?? "").trim().toLowerCase();
  if (!norm) return "generic";
  if (norm === "agy-acp" || norm === "agy" || norm === "antigravity" || norm.startsWith("agy-")) {
    return "agy";
  }
  if (
    norm === "codex-acp" ||
    norm === "codex" ||
    norm === "openai" ||
    norm.startsWith("codex-")
  ) {
    return "codex";
  }
  if (
    norm === "claude-acp" ||
    norm === "claude-code-acp" ||
    norm === "claude-code" ||
    norm === "claude" ||
    norm.startsWith("claude-")
  ) {
    return "claude";
  }
  if (norm === "pi-acp" || norm === "pi" || norm.startsWith("pi-")) {
    return "pi";
  }
  return "generic";
}

export interface ProviderBrandIconProps {
  provider?: string | null;
  size?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * Bespoke, crisp inline SVG CLI brand marks tuned for 13-14px rendering in both Light & Dark themes:
 * - `agy-acp`: 4-point Gemini/Antigravity prism spark
 * - `codex-acp`: 6-petal geometric hexagonal knot/bloom
 * - `claude-acp` / `claude-code-acp`: multi-ray Anthropic sunburst spark
 * - `pi-acp`: geometric `π` symbol mark
 * - fallback: clean terminal-spark mark
 */
export function ProviderBrandIcon({
  provider,
  size = 13.5,
  className,
  style,
}: ProviderBrandIconProps) {
  const kind = resolveProviderBrandKind(provider);
  const mergedClass = className
    ? `nous-provider-brand-icon nous-provider-brand-icon--${kind} ${className}`
    : `nous-provider-brand-icon nous-provider-brand-icon--${kind}`;

  const commonProps = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    xmlns: "http://www.w3.org/2000/svg",
    "aria-hidden": true as const,
    focusable: false as const,
    "data-testid": "provider-brand-icon",
    "data-provider-brand": kind,
    className: mergedClass,
    style: { flexShrink: 0, display: "block", ...style },
  };

  switch (kind) {
    case "agy":
      return (
        <svg {...commonProps}>
          <path
            d="M8 1.25C8.58 4.88 11.12 7.42 14.75 8C11.12 8.58 8.58 11.12 8 14.75C7.42 11.12 4.88 8.58 1.25 8C4.88 7.42 7.42 4.88 8 1.25Z"
            fill="currentColor"
          />
          <path
            d="M8 4.35L9.05 6.95L11.65 8L9.05 9.05L8 11.65L6.95 9.05L4.35 8L6.95 6.95L8 4.35Z"
            fill="var(--bg-surface, #ffffff)"
            fillOpacity="0.28"
          />
        </svg>
      );

    case "codex":
      return (
        <svg {...commonProps}>
          <path
            d="M8 2.15C9.45 2.15 10.65 3.12 10.94 4.46L12.74 5.5C13.99 6.22 14.43 7.82 13.71 9.07C13.38 9.65 12.86 10.08 12.26 10.31V11.35C12.26 12.79 11.09 13.96 9.65 13.96C9 13.96 8.4 13.72 7.95 13.32C7.49 13.72 6.89 13.96 6.24 13.96C4.8 13.96 3.63 12.79 3.63 11.35V10.31C3.03 10.08 2.51 9.65 2.18 9.07C1.46 7.82 1.9 6.22 3.15 5.5L4.95 4.46C5.24 3.12 6.44 2.15 8 2.15Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <polygon
            points="8,5.4 10.25,6.7 10.25,9.3 8,10.6 5.75,9.3 5.75,6.7"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
          />
          <path
            d="M8 2.4V5.4M12.95 5.8L10.25 6.7M12.1 10.35L10.25 9.3M8 13.45V10.6M3.8 10.35L5.75 9.3M2.95 5.8L5.75 6.7"
            stroke="currentColor"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
        </svg>
      );

    case "claude":
      return (
        <svg {...commonProps}>
          <path
            d="M8 1.6V14.4M1.6 8H14.4M3.45 3.45L12.55 12.55M12.55 3.45L3.45 12.55"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
          <path
            d="M5.55 2.15L10.45 13.85M10.45 2.15L5.55 13.85M2.15 5.55L13.85 10.45M13.85 5.55L2.15 10.45"
            stroke="currentColor"
            strokeWidth="1.05"
            strokeLinecap="round"
            opacity="0.72"
          />
          <circle cx="8" cy="8" r="1.6" fill="currentColor" />
        </svg>
      );

    case "pi":
      return (
        <svg {...commonProps}>
          <path
            d="M2.2 4.95C3.55 4.25 5.1 4.1 7.2 4.1H13.8"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <path
            d="M5.9 4.25L5.15 12.45"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <path
            d="M10.45 4.25L10.25 10.95C10.22 11.95 10.78 12.55 11.68 12.55C12.32 12.55 12.84 12.22 13.2 11.68"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "generic":
    default:
      return (
        <svg {...commonProps}>
          <rect
            x="1.75"
            y="2.75"
            width="12.5"
            height="10.5"
            rx="2.25"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M4.75 6.25L6.85 8L4.75 9.75M8.4 9.75H11.25"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
