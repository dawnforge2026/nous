import { useId } from "react";

export interface NousBrandMarkProps {
  size?: number;
  title?: string;
}

/**
 * Canonical "Prism Facet" symbolic brand mark for Nous (porcelain-white squircle housing an
 * isometric faceted blue-violet crystal prism — zero letter-"N" fallback).
 */
export function NousBrandMark({ size = 24, title = "Nous" }: NousBrandMarkProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const bgId = `pf-bg-${uid}`;
  const topId = `pf-top-${uid}`;
  const leftId = `pf-left-${uid}`;
  const rightId = `pf-right-${uid}`;
  const innerId = `pf-inner-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 120 120"
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={title}
      style={{ display: "block", flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={bgId} x1="60" y1="4" x2="60" y2="118" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#EBF0FA" />
        </linearGradient>
        <linearGradient id={topId} x1="60" y1="20" x2="60" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#67E8F9" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
        <linearGradient id={leftId} x1="26" y1="42" x2="60" y2="96" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3B82F6" />
          <stop offset="100%" stopColor="#1D4ED8" />
        </linearGradient>
        <linearGradient id={rightId} x1="94" y1="42" x2="60" y2="98" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#818CF8" />
          <stop offset="100%" stopColor="#4338CA" />
        </linearGradient>
        <linearGradient id={innerId} x1="46" y1="42" x2="74" y2="76" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#DBEAFE" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="112" height="112" rx="27" fill={`url(#${bgId})`} />
      <rect
        x="4.75"
        y="4.75"
        width="110.5"
        height="110.5"
        rx="26.25"
        stroke="#D8E1F0"
        strokeWidth="1.5"
      />
      <ellipse cx="60" cy="99" rx="24" ry="5" fill="#3B82F6" opacity="0.14" />
      <polygon points="60,21 91,41 60,57 29,41" fill={`url(#${topId})`} />
      <polygon points="29,41 60,57 60,95 29,75" fill={`url(#${leftId})`} />
      <polygon points="91,41 91,75 60,95 60,57" fill={`url(#${rightId})`} />
      <polygon points="60,41 74,57 60,74 46,57" fill={`url(#${innerId})`} opacity="0.92" />
      <path
        d="M29 41 L60 57 L91 41 M60 57 L60 95"
        stroke="#FFFFFF"
        strokeWidth="1.6"
        strokeOpacity="0.55"
        strokeLinejoin="round"
      />
    </svg>
  );
}
