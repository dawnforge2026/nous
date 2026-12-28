export type MermaidThemeMode = "light" | "dark";

export type MermaidDiagramKind =
  | "flowchart"
  | "sequence"
  | "state"
  | "class"
  | "er"
  | "gantt"
  | "pie"
  | "mindmap"
  | "gitGraph"
  | "timeline"
  | "journey"
  | "quadrant"
  | "xychart"
  | "sankey"
  | "architecture"
  | "diagram";

export interface MermaidDiagramTypeInfo {
  kind: MermaidDiagramKind;
  /** Full badge label displayed in card header (e.g. `Mermaid · 流程图`). */
  label: string;
  /** Compact label for narrow containers / mobile viewports. */
  shortLabel: string;
  /** Suggested filename stem for SVG export. */
  fileStem: string;
}

export interface RenderedMermaidDiagram {
  svg: string;
  width: number | null;
  height: number | null;
}

export const SYSTEM_CJK_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';

export const MERMAID_CACHE_MAX_ENTRIES = 64;

const MERMAID_LANGUAGES = new Set(["mermaid", "mmd"]);

export function isMermaidLanguage(language: string | null | undefined): boolean {
  if (!language) return false;
  return MERMAID_LANGUAGES.has(language.trim().toLowerCase());
}

export function normalizeMermaidSource(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

/**
 * Strips leading YAML frontmatter (`--- ... ---`), Mermaid `%%{...}%%` directives,
 * and `%%` comment lines to reveal the first diagram declaration line.
 */
function extractFirstDiagramLine(source: string): string {
  const lines = normalizeMermaidSource(source).split("\n");
  let idx = 0;

  // Skip leading YAML frontmatter
  if (lines[idx]?.trim() === "---") {
    idx += 1;
    while (idx < lines.length && lines[idx]?.trim() !== "---") {
      idx += 1;
    }
    if (idx < lines.length && lines[idx]?.trim() === "---") {
      idx += 1;
    }
  }

  let inDirectiveBlock = false;
  while (idx < lines.length) {
    const trimmed = (lines[idx] ?? "").trim();
    idx += 1;
    if (!trimmed) continue;
    if (inDirectiveBlock) {
      if (trimmed.includes("}%%")) {
        inDirectiveBlock = false;
      }
      continue;
    }
    if (trimmed.startsWith("%%{")) {
      if (!trimmed.includes("}%%")) {
        inDirectiveBlock = true;
      }
      continue;
    }
    if (trimmed.startsWith("%%")) continue;
    return trimmed;
  }
  return "";
}

export function detectMermaidDiagramType(source: string): MermaidDiagramTypeInfo {
  const first = extractFirstDiagramLine(source);
  const token = first.split(/[\s:(;{]/)[0]?.toLowerCase() ?? "";

  if (token === "flowchart" || token === "graph" || token === "flowchart-v2" || token === "flowchart-elk") {
    return { kind: "flowchart", label: "Mermaid · 流程图", shortLabel: "流程图", fileStem: "mermaid-flowchart" };
  }
  if (token === "sequencediagram") {
    return { kind: "sequence", label: "Mermaid · 时序图", shortLabel: "时序图", fileStem: "mermaid-sequence" };
  }
  if (token === "statediagram" || token === "statediagram-v2") {
    return { kind: "state", label: "Mermaid · 状态图", shortLabel: "状态图", fileStem: "mermaid-state" };
  }
  if (token === "classdiagram" || token === "classdiagram-v2") {
    return { kind: "class", label: "Mermaid · 类图", shortLabel: "类图", fileStem: "mermaid-class" };
  }
  if (token === "erdiagram") {
    return { kind: "er", label: "Mermaid · ER 图", shortLabel: "ER 图", fileStem: "mermaid-er" };
  }
  if (token === "gantt") {
    return { kind: "gantt", label: "Mermaid · 甘特图", shortLabel: "甘特图", fileStem: "mermaid-gantt" };
  }
  if (token === "pie") {
    return { kind: "pie", label: "Mermaid · 饼图", shortLabel: "饼图", fileStem: "mermaid-pie" };
  }
  if (token === "mindmap") {
    return { kind: "mindmap", label: "Mermaid · 思维导图", shortLabel: "思维导图", fileStem: "mermaid-mindmap" };
  }
  if (token === "gitgraph") {
    return { kind: "gitGraph", label: "Mermaid · Git 图", shortLabel: "Git 图", fileStem: "mermaid-gitgraph" };
  }
  if (token === "timeline") {
    return { kind: "timeline", label: "Mermaid · 时间线", shortLabel: "时间线", fileStem: "mermaid-timeline" };
  }
  if (token === "journey") {
    return { kind: "journey", label: "Mermaid · 旅程图", shortLabel: "旅程图", fileStem: "mermaid-journey" };
  }
  if (token === "quadrantchart") {
    return { kind: "quadrant", label: "Mermaid · 象限图", shortLabel: "象限图", fileStem: "mermaid-quadrant" };
  }
  if (token === "xychart" || token === "xychart-beta") {
    return { kind: "xychart", label: "Mermaid · XY 图表", shortLabel: "XY 图", fileStem: "mermaid-xychart" };
  }
  if (token === "sankey" || token === "sankey-beta") {
    return { kind: "sankey", label: "Mermaid · 桑基图", shortLabel: "桑基图", fileStem: "mermaid-sankey" };
  }
  if (
    token === "architecture" ||
    token === "architecture-beta" ||
    token === "block" ||
    token === "block-beta" ||
    token.startsWith("c4")
  ) {
    return { kind: "architecture", label: "Mermaid · 架构图", shortLabel: "架构图", fileStem: "mermaid-architecture" };
  }

  return { kind: "diagram", label: "Mermaid 图表", shortLabel: "Mermaid", fileStem: "mermaid-diagram" };
}

/**
 * Detects whether the raw (un-stabilized) streaming Markdown currently ends inside an
 * unclosed `mermaid` / `mmd` fenced code block, returning its normalized partial source.
 * Returns `null` when all Mermaid fences are closed (allowing earlier completed diagrams
 * in the same streaming turn to render immediately without waiting for turn completion).
 */
export function extractUnclosedTrailingMermaidSource(rawMarkdown: string): string | null {
  if (!rawMarkdown) return null;
  const lines = rawMarkdown.replace(/\r\n/g, "\n").split("\n");
  let openFenceChar: string | null = null;
  let openFenceLen = 0;
  let openLang = "";
  let blockLines: string[] = [];

  for (const line of lines) {
    const trimmedStart = line.replace(/^[ \t]{0,3}/, "");
    if (!openFenceChar) {
      const openMatch = /^(`{3,}|~{3,})[ \t]*([^\s`~]*)/.exec(trimmedStart);
      if (openMatch) {
        openFenceChar = openMatch[1]![0]!;
        openFenceLen = openMatch[1]!.length;
        openLang = (openMatch[2] ?? "").trim().toLowerCase();
        blockLines = [];
      }
    } else {
      const closeRe = new RegExp(`^${openFenceChar === "`" ? "`" : "~"}{${openFenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmedStart)) {
        openFenceChar = null;
        openFenceLen = 0;
        openLang = "";
        blockLines = [];
      } else {
        blockLines.push(line);
      }
    }
  }

  if (openFenceChar && isMermaidLanguage(openLang)) {
    return normalizeMermaidSource(blockLines.join("\n"));
  }
  return null;
}

/**
 * Calm Precision v2 theme variables for Mermaid (`theme: "base"`).
 * Explicitly defines node text, edge label, actor, signal, and note colors so Mermaid
 * never falls back to harsh yellow/purple defaults or CSS relative-color edge cases.
 */
export function buildMermaidThemeVariables(theme: MermaidThemeMode): Record<string, string | boolean> {
  if (theme === "dark") {
    return {
      darkMode: true,
      fontFamily: SYSTEM_CJK_FONT_STACK,
      fontSize: "14px",
      background: "#131519",
      mainBkg: "#1c2028",
      primaryColor: "#1c2028",
      primaryTextColor: "#f3f4f6",
      primaryBorderColor: "#3a4252",
      nodeBkg: "#1c2028",
      nodeBorder: "#3a4252",
      nodeTextColor: "#f3f4f6",
      secondaryColor: "#181d27",
      secondaryTextColor: "#e5e7eb",
      secondaryBorderColor: "#374151",
      tertiaryColor: "#1f2430",
      tertiaryTextColor: "#f3f4f6",
      tertiaryBorderColor: "#4b5563",
      clusterBkg: "#161920",
      clusterBorder: "#323948",
      defaultLinkColor: "#8b98ad",
      lineColor: "#8b98ad",
      arrowheadColor: "#93a3ba",
      textColor: "#f3f4f6",
      titleColor: "#f3f4f6",
      edgeLabelBackground: "#181a20",
      flowchartEdgeLabelBackground: "#181a20",
      flowchartEdgeLabelColor: "#e5e7eb",
      actorBkg: "#1c2028",
      actorBorder: "#4b5563",
      actorTextColor: "#f3f4f6",
      actorLineColor: "#4b5563",
      signalColor: "#93a3ba",
      signalTextColor: "#f3f4f6",
      labelBoxBkgColor: "#181a20",
      labelBoxBorderColor: "#3a4252",
      labelTextColor: "#e5e7eb",
      loopTextColor: "#e5e7eb",
      activationBkgColor: "#1e293b",
      activationBorderColor: "#60a5fa",
      noteBkgColor: "#1e2536",
      noteBorderColor: "#3b82f6",
      noteTextColor: "#e5e7eb",
      sectionBkgColor: "#181a20",
      altSectionBkgColor: "#1c1f26",
      gridColor: "#2d3340",
      todayLineColor: "#60a5fa",
      taskBkgColor: "#2563eb",
      taskBorderColor: "#60a5fa",
      taskTextColor: "#f8fafc",
      activeTaskBkgColor: "#1d4ed8",
      doneTaskBkgColor: "#0f766e",
      critBkgColor: "#b91c1c",
      pie1: "#60a5fa",
      pie2: "#2dd4bf",
      pie3: "#a78bfa",
      pie4: "#f59e0b",
      pie5: "#f87171",
      pie6: "#38bdf8",
      pieTitleTextColor: "#f3f4f6",
      pieSectionTextColor: "#0e0f12",
      pieLegendTextColor: "#e5e7eb",
      pieStrokeColor: "#181a20",
      git0: "#60a5fa",
      git1: "#2dd4bf",
      git2: "#a78bfa",
      git3: "#f59e0b",
      gitBranchLabel0: "#f8fafc",
      gitBranchLabel1: "#f8fafc",
      commitLabelColor: "#e5e7eb",
      commitLabelBackground: "#181a20",
      strokeWidth: "1.25px",
    };
  }

  return {
    darkMode: false,
    fontFamily: SYSTEM_CJK_FONT_STACK,
    fontSize: "14px",
    background: "#ffffff",
    mainBkg: "#f7f7f8",
    primaryColor: "#f7f7f8",
    primaryTextColor: "#111827",
    primaryBorderColor: "#cbd5e1",
    nodeBkg: "#f7f7f8",
    nodeBorder: "#cbd5e1",
    nodeTextColor: "#111827",
    secondaryColor: "#eff6ff",
    secondaryTextColor: "#1e3a8a",
    secondaryBorderColor: "#93c5fd",
    tertiaryColor: "#f3f4f6",
    tertiaryTextColor: "#111827",
    tertiaryBorderColor: "#d1d5db",
    clusterBkg: "#fafafa",
    clusterBorder: "#d4d4d8",
    defaultLinkColor: "#64748b",
    lineColor: "#64748b",
    arrowheadColor: "#475569",
    textColor: "#111827",
    titleColor: "#111827",
    edgeLabelBackground: "#ffffff",
    flowchartEdgeLabelBackground: "#ffffff",
    flowchartEdgeLabelColor: "#334155",
    actorBkg: "#f7f7f8",
    actorBorder: "#cbd5e1",
    actorTextColor: "#111827",
    actorLineColor: "#cbd5e1",
    signalColor: "#475569",
    signalTextColor: "#111827",
    labelBoxBkgColor: "#ffffff",
    labelBoxBorderColor: "#cbd5e1",
    labelTextColor: "#334155",
    loopTextColor: "#334155",
    activationBkgColor: "#dbeafe",
    activationBorderColor: "#2563eb",
    noteBkgColor: "#eff6ff",
    noteBorderColor: "#93c5fd",
    noteTextColor: "#1e3a8a",
    sectionBkgColor: "#f7f7f8",
    altSectionBkgColor: "#ffffff",
    gridColor: "#e4e4e7",
    todayLineColor: "#2563eb",
    taskBkgColor: "#2563eb",
    taskBorderColor: "#1d4ed8",
    taskTextColor: "#ffffff",
    activeTaskBkgColor: "#1d4ed8",
    doneTaskBkgColor: "#0f766e",
    critBkgColor: "#b91c1c",
    pie1: "#2563eb",
    pie2: "#0f766e",
    pie3: "#7c3aed",
    pie4: "#d97706",
    pie5: "#dc2626",
    pie6: "#0284c7",
    pieTitleTextColor: "#111827",
    pieSectionTextColor: "#ffffff",
    pieLegendTextColor: "#334155",
    pieStrokeColor: "#ffffff",
    git0: "#2563eb",
    git1: "#0f766e",
    git2: "#7c3aed",
    git3: "#d97706",
    gitBranchLabel0: "#ffffff",
    gitBranchLabel1: "#ffffff",
    commitLabelColor: "#334155",
    commitLabelBackground: "#ffffff",
    strokeWidth: "1.25px",
  };
}

export function buildMermaidInitializeConfig(theme: MermaidThemeMode): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    fontFamily: SYSTEM_CJK_FONT_STACK,
    suppressErrorRendering: true,
    themeVariables: buildMermaidThemeVariables(theme),
    flowchart: {
      htmlLabels: false,
      useMaxWidth: true,
      curve: "basis",
      padding: 14,
    },
    sequence: {
      useMaxWidth: true,
      wrap: true,
      actorMargin: 44,
      messageMargin: 36,
    },
    state: {
      useMaxWidth: true,
    },
    er: {
      useMaxWidth: true,
    },
    gantt: {
      useMaxWidth: true,
    },
  };
}

export function parseSvgDimensions(svg: string): { width: number | null; height: number | null } {
  const viewBoxMatch = /\bviewBox\s*=\s*["']\s*[-+]?[\d.]+[\s,]+[-+]?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(
    svg,
  );
  if (viewBoxMatch) {
    const w = Number(viewBoxMatch[1]);
    const h = Number(viewBoxMatch[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }
  const widthMatch = /<svg\b[^>]*\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(svg);
  const heightMatch = /<svg\b[^>]*\bheight\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(svg);
  const w = widthMatch ? Number(widthMatch[1]) : NaN;
  const h = heightMatch ? Number(heightMatch[1]) : NaN;
  return {
    width: Number.isFinite(w) && w > 0 ? Math.ceil(w) : null,
    height: Number.isFinite(h) && h > 0 ? Math.ceil(h) : null,
  };
}

/**
 * Ensures the rendered SVG carries explicit XML namespace for standalone `.svg` download
 * and defensively removes any unexpected `<script>` tags.
 */
export function sanitizeRenderedMermaidSvg(rawSvg: string): string {
  let svg = rawSvg.trim();
  svg = svg.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  if (svg.startsWith("<svg") && !/\bxmlns=/.test(svg.slice(0, 200))) {
    svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return svg;
}

// =========================================================================
// Bounded LRU SVG Cache (max 64 entries)
// =========================================================================

const svgLruCache = new Map<string, RenderedMermaidDiagram>();

export function buildMermaidCacheKey(normalizedSource: string, theme: MermaidThemeMode): string {
  return `${theme}\0${normalizedSource}`;
}

export function getCachedMermaidSvg(
  normalizedSource: string,
  theme: MermaidThemeMode,
): RenderedMermaidDiagram | null {
  const key = buildMermaidCacheKey(normalizedSource, theme);
  const hit = svgLruCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency
  svgLruCache.delete(key);
  svgLruCache.set(key, hit);
  return hit;
}

export function setCachedMermaidSvg(
  normalizedSource: string,
  theme: MermaidThemeMode,
  rendered: RenderedMermaidDiagram,
): void {
  const key = buildMermaidCacheKey(normalizedSource, theme);
  if (svgLruCache.has(key)) {
    svgLruCache.delete(key);
  }
  svgLruCache.set(key, rendered);
  while (svgLruCache.size > MERMAID_CACHE_MAX_ENTRIES) {
    const oldestKey = svgLruCache.keys().next().value;
    if (oldestKey === undefined) break;
    svgLruCache.delete(oldestKey);
  }
}

export function clearMermaidSvgCache(): void {
  svgLruCache.clear();
}

export function getMermaidSvgCacheSize(): number {
  return svgLruCache.size;
}

// =========================================================================
// Lazy Dynamic Loader & Serialized Render Queue
// =========================================================================

interface MermaidRuntimeLike {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

let mermaidModulePromise: Promise<MermaidRuntimeLike> | null = null;
let lastInitializedTheme: MermaidThemeMode | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;

async function loadMermaidRuntime(): Promise<MermaidRuntimeLike> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid").then((mod) => {
      const runtime = (mod.default ?? mod) as unknown as MermaidRuntimeLike;
      return runtime;
    });
  }
  return mermaidModulePromise;
}

export function cleanupMermaidTempNodes(renderId: string): void {
  if (typeof document === "undefined") return;
  const candidateIds = [renderId, `d${renderId}`, `${renderId}-svg`];
  for (const id of candidateIds) {
    const el = document.getElementById(id);
    if (el && el.parentElement === document.body) {
      el.remove();
    }
  }
  for (const el of Array.from(document.querySelectorAll('body > svg[aria-roledescription="error"], body > .mermaid-error'))) {
    el.remove();
  }
}

export function formatMermaidErrorMessage(err: unknown): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : err && typeof err === "object" && "str" in err && typeof (err as { str?: unknown }).str === "string"
          ? (err as { str: string }).str
          : "Mermaid 语法解析失败";
  const cleaned = raw.trim();
  return cleaned.length > 420 ? `${cleaned.slice(0, 420)}…` : cleaned || "Mermaid 语法解析失败";
}

/**
 * Lazily loads Mermaid on demand, initializes Calm Precision theme config,
 * renders the diagram serialized to avoid global config races, and caches the
 * sanitized SVG + intrinsic dimensions in the bounded LRU cache.
 */
export async function renderMermaidDiagram(
  rawSource: string,
  theme: MermaidThemeMode,
): Promise<RenderedMermaidDiagram> {
  const normalized = normalizeMermaidSource(rawSource);
  if (!normalized) {
    throw new Error("空的 Mermaid 图表代码");
  }

  const cached = getCachedMermaidSvg(normalized, theme);
  if (cached) return cached;

  let resolveTask!: (value: RenderedMermaidDiagram) => void;
  let rejectTask!: (reason?: unknown) => void;
  const resultPromise = new Promise<RenderedMermaidDiagram>((res, rej) => {
    resolveTask = res;
    rejectTask = rej;
  });

  renderQueue = renderQueue
    .catch(() => {})
    .then(async () => {
      const rechecked = getCachedMermaidSvg(normalized, theme);
      if (rechecked) {
        resolveTask(rechecked);
        return;
      }

      const renderId = `nous_mmd_${++renderSeq}`;
      try {
        const mermaid = await loadMermaidRuntime();
        if (lastInitializedTheme !== theme) {
          mermaid.initialize(buildMermaidInitializeConfig(theme));
          lastInitializedTheme = theme;
        }
        const out = await mermaid.render(renderId, normalized);
        const svg = sanitizeRenderedMermaidSvg(out.svg);
        const dims = parseSvgDimensions(svg);
        const rendered: RenderedMermaidDiagram = {
          svg,
          width: dims.width,
          height: dims.height,
        };
        setCachedMermaidSvg(normalized, theme, rendered);
        cleanupMermaidTempNodes(renderId);
        resolveTask(rendered);
      } catch (err) {
        cleanupMermaidTempNodes(renderId);
        rejectTask(new Error(formatMermaidErrorMessage(err)));
      }
    });

  return resultPromise;
}
