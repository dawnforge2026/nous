import hljs from "highlight.js/lib/core";
import hljsBash from "highlight.js/lib/languages/bash";
import hljsC from "highlight.js/lib/languages/c";
import hljsCpp from "highlight.js/lib/languages/cpp";
import hljsCss from "highlight.js/lib/languages/css";
import hljsDiff from "highlight.js/lib/languages/diff";
import hljsDockerfile from "highlight.js/lib/languages/dockerfile";
import hljsGo from "highlight.js/lib/languages/go";
import hljsIni from "highlight.js/lib/languages/ini";
import hljsJava from "highlight.js/lib/languages/java";
import hljsJavascript from "highlight.js/lib/languages/javascript";
import hljsJson from "highlight.js/lib/languages/json";
import hljsMakefile from "highlight.js/lib/languages/makefile";
import hljsMarkdown from "highlight.js/lib/languages/markdown";
import hljsPhp from "highlight.js/lib/languages/php";
import hljsPowershell from "highlight.js/lib/languages/powershell";
import hljsPython from "highlight.js/lib/languages/python";
import hljsRuby from "highlight.js/lib/languages/ruby";
import hljsRust from "highlight.js/lib/languages/rust";
import hljsScss from "highlight.js/lib/languages/scss";
import hljsSql from "highlight.js/lib/languages/sql";
import hljsSwift from "highlight.js/lib/languages/swift";
import hljsTypescript from "highlight.js/lib/languages/typescript";
import hljsXml from "highlight.js/lib/languages/xml";
import hljsYaml from "highlight.js/lib/languages/yaml";
import { normalizeRepoRelPath } from "./helpers.js";

hljs.registerLanguage("bash", hljsBash);
hljs.registerLanguage("c", hljsC);
hljs.registerLanguage("cpp", hljsCpp);
hljs.registerLanguage("css", hljsCss);
hljs.registerLanguage("diff", hljsDiff);
hljs.registerLanguage("dockerfile", hljsDockerfile);
hljs.registerLanguage("go", hljsGo);
hljs.registerLanguage("ini", hljsIni);
hljs.registerLanguage("java", hljsJava);
hljs.registerLanguage("javascript", hljsJavascript);
hljs.registerLanguage("json", hljsJson);
hljs.registerLanguage("makefile", hljsMakefile);
hljs.registerLanguage("markdown", hljsMarkdown);
hljs.registerLanguage("php", hljsPhp);
hljs.registerLanguage("powershell", hljsPowershell);
hljs.registerLanguage("python", hljsPython);
hljs.registerLanguage("ruby", hljsRuby);
hljs.registerLanguage("rust", hljsRust);
hljs.registerLanguage("scss", hljsScss);
hljs.registerLanguage("sql", hljsSql);
hljs.registerLanguage("swift", hljsSwift);
hljs.registerLanguage("typescript", hljsTypescript);
hljs.registerLanguage("xml", hljsXml);
hljs.registerLanguage("yaml", hljsYaml);

export const FILE_PREVIEW_MAX_HIGHLIGHT_LINES = 5_000;
export const FILE_PREVIEW_LINE_HEIGHT_PX = 20;
export const FILE_PREVIEW_OVERSCAN_LINES = 25;

export const FILE_PREVIEW_EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = Object.freeze({
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".pyi": "python",
  ".rs": "rust",
  ".go": "go",
  ".json": "json",
  ".jsonc": "json",
  ".css": "css",
  ".scss": "scss",
  ".less": "css",
  ".html": "xml",
  ".htm": "xml",
  ".xml": "xml",
  ".svg": "xml",
  ".plist": "xml",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".md": "markdown",
  ".markdown": "markdown",
  ".mdx": "markdown",
  ".sql": "sql",
  ".swift": "swift",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".rb": "ruby",
  ".php": "php",
  ".toml": "ini",
  ".ini": "ini",
  ".cfg": "ini",
  ".conf": "ini",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".diff": "diff",
  ".patch": "diff",
});

const BASENAME_LANGUAGE_MAP: Readonly<Record<string, string>> = Object.freeze({
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".bash_profile": "bash",
});

/**
 * Resolves an explicit `highlight.js` language name from a file path or basename.
 * Never performs auto-detection; returns `null` for unknown extensions.
 */
export function resolveFileHighlightLanguage(filePathOrName: string | null | undefined): string | null {
  if (!filePathOrName) return null;
  const clean = filePathOrName.trim().replace(/[\\/]+$/, "");
  if (!clean) return null;
  const sepIdx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = (sepIdx >= 0 ? clean.slice(sepIdx + 1) : clean).toLowerCase();
  if (!base) return null;

  if (base in BASENAME_LANGUAGE_MAP) {
    return BASENAME_LANGUAGE_MAP[base]!;
  }
  if (base.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return null;
  const ext = base.slice(dotIdx);
  return FILE_PREVIEW_EXTENSION_LANGUAGE_MAP[ext] ?? null;
}

export interface HighlightedSourceToken {
  text: string;
  className?: string;
}

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&amp;/g, "&");
}

/**
 * Parses `highlight.js` HTML output into structured per-line React token arrays
 * (`Array<Array<{ text, className? }>>`) so `InspectorFilesPane` renders crisp syntax
 * highlighting with pure React `<span>` nodes and ZERO `dangerouslySetInnerHTML`.
 */
export function parseHighlightedHtmlToLineTokens(html: string): HighlightedSourceToken[][] {
  const lines: HighlightedSourceToken[][] = [[]];
  const classStack: string[] = [];
  const tokenRe = /<(\/?)span(?:\s+class="([^"]*)")?[^>]*>|([^<]+)/gi;

  const pushText = (rawText: string) => {
    const decoded = decodeHtmlEntities(rawText);
    const activeClass = classStack.length > 0 ? classStack.join(" ") : undefined;
    const parts = decoded.split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        lines.push([]);
      }
      const segment = parts[i]!;
      if (segment.length > 0) {
        lines[lines.length - 1]!.push(
          activeClass ? { text: segment, className: activeClass } : { text: segment },
        );
      }
    }
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[3] !== undefined) {
      pushText(match[3]);
    } else if (match[1] === "/") {
      classStack.pop();
    } else {
      classStack.push(match[2] ?? "");
    }
  }
  return lines;
}

/**
 * Highlights source lines into structured React token arrays using an explicit `highlight.js` language.
 * Safely falls back to `null` (plain text) when language is unknown, empty, or exceeds
 * `FILE_PREVIEW_MAX_HIGHLIGHT_LINES` (5,000 lines).
 */
export function highlightSourceLines(
  lines: readonly string[],
  language: string | null,
  maxLines: number = FILE_PREVIEW_MAX_HIGHLIGHT_LINES,
): HighlightedSourceToken[][] | null {
  if (!language || lines.length === 0 || lines.length > maxLines) {
    return null;
  }
  if (!hljs.getLanguage(language)) {
    return null;
  }
  try {
    const fullText = lines.join("\n");
    const highlighted = hljs.highlight(fullText, { language, ignoreIllegals: true }).value;
    const perLine = parseHighlightedHtmlToLineTokens(highlighted);
    if (perLine.length !== lines.length) {
      return null;
    }
    return perLine;
  } catch {
    return null;
  }
}

export interface VirtualizedLineWindow {
  startIndex: number;
  endIndex: number;
  topSpacerHeight: number;
  bottomSpacerHeight: number;
  totalHeight: number;
}

/**
 * Pure fixed-height viewport virtualization math for source code lines.
 */
export function computeVirtualizedLineWindow(params: {
  totalLines: number;
  scrollTop: number;
  viewportHeight: number;
  lineHeight?: number;
  overscan?: number;
}): VirtualizedLineWindow {
  const totalLines = Math.max(0, Math.trunc(params.totalLines));
  const lineHeight = Math.max(1, params.lineHeight ?? FILE_PREVIEW_LINE_HEIGHT_PX);
  const overscan = Math.max(0, Math.trunc(params.overscan ?? FILE_PREVIEW_OVERSCAN_LINES));
  const totalHeight = totalLines * lineHeight;

  if (totalLines === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      totalHeight: 0,
    };
  }

  const safeScrollTop = Math.max(0, Number.isFinite(params.scrollTop) ? params.scrollTop : 0);
  const safeViewport = Math.max(
    lineHeight,
    Number.isFinite(params.viewportHeight) && params.viewportHeight > 0
      ? params.viewportHeight
      : 480,
  );

  const visibleStart = Math.floor(safeScrollTop / lineHeight);
  const visibleEnd = Math.ceil((safeScrollTop + safeViewport) / lineHeight);
  const startIndex = Math.max(0, Math.min(totalLines, visibleStart - overscan));
  const endIndex = Math.max(startIndex, Math.min(totalLines, visibleEnd + overscan));

  return {
    startIndex,
    endIndex,
    topSpacerHeight: startIndex * lineHeight,
    bottomSpacerHeight: Math.max(0, (totalLines - endIndex) * lineHeight),
    totalHeight,
  };
}

export interface SourceLineRange {
  startLine: number;
  endLine: number;
}

/**
 * Computes next line highlight range & anchor for plain click vs Shift+Click range selection.
 */
export function resolveNextLineSelection(
  currentRange: SourceLineRange | null,
  anchorLine: number | null,
  clickedLine: number,
  shiftKey: boolean,
): { range: SourceLineRange; nextAnchor: number } {
  const safeClicked = Math.max(1, Math.trunc(clickedLine));
  if (shiftKey) {
    const baseAnchor = anchorLine ?? currentRange?.startLine ?? null;
    if (baseAnchor !== null && baseAnchor >= 1) {
      return {
        range: {
          startLine: Math.min(baseAnchor, safeClicked),
          endLine: Math.max(baseAnchor, safeClicked),
        },
        nextAnchor: baseAnchor,
      };
    }
  }
  return {
    range: { startLine: safeClicked, endLine: safeClicked },
    nextAnchor: safeClicked,
  };
}

/**
 * Formats a compact `@path#Lstart-Lend` quote reference for inserting into the active composer.
 * Prefers repo-relative paths when the file lives inside `cwd`.
 */
export function formatFileQuoteReference(
  filePath: string,
  range: SourceLineRange,
  cwd?: string | null,
): string {
  const normFile = filePath.trim().replace(/\\/g, "/");
  let displayPath = normFile;
  if (cwd) {
    const normCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normFile.startsWith(`${normCwd}/`)) {
      const rel = normalizeRepoRelPath(normFile.slice(normCwd.length + 1));
      if (rel) displayPath = rel;
    }
  } else if (!normFile.startsWith("/") && !/^[a-zA-Z]:\//.test(normFile)) {
    const rel = normalizeRepoRelPath(normFile);
    if (rel) displayPath = rel;
  }
  const suffix =
    range.endLine > range.startLine
      ? `#L${range.startLine}-L${range.endLine}`
      : `#L${range.startLine}`;
  return `@${displayPath}${suffix}`;
}

/**
 * Case-insensitive substring search returning 1-indexed line numbers matching `query`.
 */
export function findMatchingSourceLines(lines: readonly string[], query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.toLowerCase().includes(needle)) {
      matches.push(i + 1);
    }
  }
  return matches;
}

export const FILE_PREVIEW_PLAYBACK_RATES = [0.5, 1, 1.5, 2] as const;
export type FilePreviewPlaybackRate = (typeof FILE_PREVIEW_PLAYBACK_RATES)[number];
export const FILE_PREVIEW_VIDEO_FRAME_STEP_SECONDS = 1 / 30;

/**
 * Formats media duration in seconds into `mm:ss` or `hh:mm:ss`.
 * Returns `"--:--"` for unknown, non-finite, or negative values.
 */
export function formatMediaDuration(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "--:--";
  }
  const totalSeconds = Math.floor(seconds);
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Clamps a frame-step seek target (`currentTime + deltaSeconds`) into `[0, duration]`.
 */
export function clampVideoFrameStepTime(
  currentTime: number,
  deltaSeconds: number,
  duration?: number | null,
): number {
  const safeCurrent = Number.isFinite(currentTime) && currentTime >= 0 ? currentTime : 0;
  const safeDelta = Number.isFinite(deltaSeconds) ? deltaSeconds : 0;
  const next = safeCurrent + safeDelta;
  if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
    return Math.max(0, Math.min(duration, next));
  }
  return Math.max(0, next);
}

const MIME_AUDIO_BADGE_MAP: Readonly<Record<string, string>> = Object.freeze({
  mpeg: "MP3",
  mp3: "MP3",
  mp4: "M4A",
  "x-m4a": "M4A",
  aac: "AAC",
  wav: "WAV",
  "x-wav": "WAV",
  wave: "WAV",
  flac: "FLAC",
  "x-flac": "FLAC",
  ogg: "OGG",
  opus: "OPUS",
  webm: "WEBM",
  aiff: "AIFF",
  "x-aiff": "AIFF",
});

/**
 * Resolves a concise uppercase format badge (e.g. `MP3`, `WAV`, `FLAC`) for audio preview cards.
 */
export function resolveAudioFormatBadge(
  ext?: string | null,
  mimeType?: string | null,
  fileName?: string | null,
): string {
  const cleanExt = (ext ?? "").trim().replace(/^\.+/, "");
  if (cleanExt) {
    return cleanExt.toUpperCase();
  }
  const cleanName = (fileName ?? "").trim();
  const dotIdx = cleanName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < cleanName.length - 1) {
    return cleanName.slice(dotIdx + 1).toUpperCase();
  }
  const baseMime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const slashIdx = baseMime.indexOf("/");
  if (slashIdx > 0 && slashIdx < baseMime.length - 1) {
    const subtype = baseMime.slice(slashIdx + 1);
    return MIME_AUDIO_BADGE_MAP[subtype] ?? subtype.replace(/^x-/, "").toUpperCase();
  }
  return "AUDIO";
}

/**
 * Appends `download=1` before any `#` hash fragment so streaming media URLs trigger an
 * attachment download directly without buffering into JS memory.
 */
export function appendDownloadQueryToMediaUrl(url: string): string {
  const hashIdx = url.indexOf("#");
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  if (/[?&]download=1(?:&|$)/.test(base)) {
    return `${base}${hash}`;
  }
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}download=1${hash}`;
}
