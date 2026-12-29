import { useEffect, useMemo, useState } from "react";
import type { DurableEventRecord } from "../../lib/api.js";
import { getCachedSessionEvents } from "../../lib/conversation-session-cache.js";

export type DeliverableKind = "visual" | "media" | "file" | "report";

export type VisualLanguage = "mermaid" | "svg" | "nous-visual";
export type MediaCategory = "image" | "video" | "pdf" | "file";

export interface SessionDeliverableBase {
  id: string;
  kind: DeliverableKind;
  title: string;
  turnIndex: number;
  sessionId: string;
  createdAt: number;
}

export interface VisualDeliverable extends SessionDeliverableBase {
  kind: "visual";
  language: VisualLanguage;
  source: string;
  markdownPayload: string;
}

export interface MediaDeliverable extends SessionDeliverableBase {
  kind: "media";
  artifactId: string;
  mime: string;
  filename: string;
  byteSize: number;
  downloadUrl?: string;
  mediaType: MediaCategory;
}

export interface FileDeliverable extends SessionDeliverableBase {
  kind: "file";
  filePath: string;
  opCount: number;
  operations: string[];
}

export interface ReportDeliverable extends SessionDeliverableBase {
  kind: "report";
  markdown: string;
  previewSnippet: string;
  lineCount: number;
  headingCount: number;
}

export type SessionDeliverable =
  | VisualDeliverable
  | MediaDeliverable
  | FileDeliverable
  | ReportDeliverable;

export const JUMP_TO_SESSION_TURN_EVENT = "nous:jump-to-session-turn";
export const SESSION_TIMELINE_EVENTS_UPDATED = "nous:session-timeline-events-updated";

export interface JumpToSessionTurnDetail {
  sessionId: string;
  targetSessionId?: string;
  turnIndex: number;
}

export function dispatchJumpToSessionTurn(detail: JumpToSessionTurnDetail): boolean {
  if (typeof window === "undefined") return false;
  window.dispatchEvent(new CustomEvent<JumpToSessionTurnDetail>(JUMP_TO_SESSION_TURN_EVENT, { detail }));
  return true;
}

// Bounded in-memory LRU store of loaded rollover-chain events per session (zero extra Hub round-trips)
const MAX_PUBLISHED_SESSIONS = 15;
const publishedTimelineEventsMap = new Map<string, readonly DurableEventRecord[]>();

export function publishSessionTimelineEvents(
  sessionId: string | null | undefined,
  events: readonly DurableEventRecord[],
): void {
  const key = sessionId?.trim();
  if (!key) return;
  if (publishedTimelineEventsMap.has(key)) {
    publishedTimelineEventsMap.delete(key);
  }
  publishedTimelineEventsMap.set(key, events);
  while (publishedTimelineEventsMap.size > MAX_PUBLISHED_SESSIONS) {
    const oldest = publishedTimelineEventsMap.keys().next().value;
    if (oldest === undefined) break;
    publishedTimelineEventsMap.delete(oldest);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<{ sessionId: string }>(SESSION_TIMELINE_EVENTS_UPDATED, {
        detail: { sessionId: key },
      }),
    );
  }
}

export function getPublishedSessionTimelineEvents(
  sessionId: string | null | undefined,
  hubUrl?: string,
): readonly DurableEventRecord[] {
  const key = sessionId?.trim();
  if (!key) return [];
  const published = publishedTimelineEventsMap.get(key);
  if (published) return published;
  if (hubUrl) {
    const cached = getCachedSessionEvents(hubUrl, key);
    if (cached?.events?.length) return cached.events;
  }
  return [];
}

export function clearPublishedSessionTimelineEvents(): void {
  publishedTimelineEventsMap.clear();
}

export function useSessionDeliverables(
  sessionId: string | null | undefined,
  hubUrl?: string,
  overrideEvents?: readonly DurableEventRecord[],
): SessionDeliverable[] {
  const [rev, setRev] = useState(0);

  useEffect(() => {
    if (overrideEvents || typeof window === "undefined" || !sessionId) return undefined;
    const onUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<{ sessionId?: string }>).detail;
      if (!detail || detail.sessionId === sessionId) {
        setRev((n) => n + 1);
      }
    };
    window.addEventListener(SESSION_TIMELINE_EVENTS_UPDATED, onUpdated);
    return () => window.removeEventListener(SESSION_TIMELINE_EVENTS_UPDATED, onUpdated);
  }, [sessionId, overrideEvents]);

  return useMemo(() => {
    void rev;
    const sourceEvents = overrideEvents ?? getPublishedSessionTimelineEvents(sessionId, hubUrl);
    return extractSessionDeliverables(sourceEvents);
  }, [overrideEvents, sessionId, hubUrl, rev]);
}

function stableHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function cleanMarkdownTitle(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .replace(/[*_`~]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function findPrecedingHeading(markdown: string, offset: number): string | null {
  const prefix = markdown.slice(0, offset);
  const lines = prefix.split(/\r?\n/);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const m = /^#{1,4}\s+(.+)$/.exec(line);
    if (m) {
      const cleaned = cleanMarkdownTitle(m[1]!);
      if (cleaned) return cleaned;
    }
    // Stop scanning backwards once we hit another code fence
    if (line.startsWith("```") || line.startsWith("~~~")) break;
  }
  return null;
}

function defaultVisualTitle(language: VisualLanguage, source: string, idx: number): string {
  if (language === "mermaid") {
    const first = source.trim().split(/\r?\n/)[0]?.trim().toLowerCase() ?? "";
    if (first.startsWith("sequencediagram")) return "Mermaid 时序图";
    if (first.startsWith("flowchart") || first.startsWith("graph")) return "Mermaid 流程图";
    if (first.startsWith("erdiagram")) return "Mermaid ER 图";
    if (first.startsWith("classdiagram")) return "Mermaid 类图";
    if (first.startsWith("statediagram")) return "Mermaid 状态图";
    if (first.startsWith("gantt")) return "Mermaid 甘特图";
    return `Mermaid 图表 #${idx}`;
  }
  if (language === "svg") return `SVG 矢量图 #${idx}`;
  return `交互式可视化 #${idx}`;
}

const VISUAL_BLOCK_RE =
  /```(mermaid|svg|nous-visual|html-visual)(?:[ \t]+([^\r\n]*))?\r?\n([\s\S]*?)```/gi;

function classifyMediaType(mime: string, filename: string): MediaCategory {
  const m = mime.toLowerCase();
  const f = filename.toLowerCase();
  if (m.startsWith("image/") || /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i.test(f)) {
    return "image";
  }
  if (m.startsWith("video/") || /\.(?:mp4|webm|mov|mkv|avi)$/i.test(f)) {
    return "video";
  }
  if (m === "application/pdf" || f.endsWith(".pdf")) {
    return "pdf";
  }
  return "file";
}

function normalizeCandidateFilePath(raw: string): string | null {
  let s = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!s) return null;
  if (/^(?:https?|data|mailto|javascript):/i.test(s)) return null;
  if (s.includes("\n") || s.includes("\r") || s.length > 320) return null;
  s = s.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
  s = s.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!s || s === "." || s === "/" || s === "/dev/null") return null;
  // Require either a path separator or a file extension
  if (!s.includes("/") && !/\.[a-zA-Z0-9]{1,12}$/.test(s)) return null;
  return s;
}

const FILE_MUTATION_TOOL_RE =
  /^(?:write_file|edit_file|create_file|replace_file_content|multi_replace_file_content|write_to_file|apply_patch|patch|str_replace(?:_editor)?|insert_text_file|delete_file|remove_file|rename_file|move_file|notebook_edit|writefile|editfile|write|edit)$/i;

const FILE_MUTATION_TITLE_RE =
  /^(?:edit|write|update|create|modify|patch|delete|remove)(?:\s*[:：]|\s+)(\S+)/i;

function extractPathsFromPatchText(patch: string): string[] {
  const paths: string[] = [];
  for (const m of patch.matchAll(/^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/gm)) {
    const p = normalizeCandidateFilePath(m[1]!);
    if (p) paths.push(p);
  }
  for (const m of patch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\r\n]+)/gm)) {
    const p = normalizeCandidateFilePath(m[1]!);
    if (p) paths.push(p);
  }
  return paths;
}

function extractFilePathsFromToolInput(
  toolName: string,
  toolCategory: string | undefined,
  input: unknown,
): { paths: string[]; op: string } {
  const trimmedName = toolName.trim();
  const titleMatch = FILE_MUTATION_TITLE_RE.exec(trimmedName);
  const isMutationTool =
    toolCategory === "file_edit" ||
    FILE_MUTATION_TOOL_RE.test(trimmedName) ||
    Boolean(titleMatch);

  const found: string[] = [];
  if (titleMatch) {
    const p = normalizeCandidateFilePath(titleMatch[1]!);
    if (p) found.push(p);
  }

  if (!isMutationTool && found.length === 0) {
    // Still check for patch text inside generic tools if explicitly an apply_patch payload
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const rec = input as Record<string, unknown>;
      if (typeof rec.patch === "string") {
        const patchPaths = extractPathsFromPatchText(rec.patch);
        if (patchPaths.length > 0) return { paths: patchPaths, op: "patch" };
      }
    }
    return { paths: [], op: "edit" };
  }

  const op = /create|add|write/i.test(trimmedName)
    ? "write"
    : /delete|remove/i.test(trimmedName)
      ? "delete"
      : /patch/i.test(trimmedName)
        ? "patch"
        : "edit";

  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    const pathKeys = [
      "path",
      "Path",
      "file_path",
      "filePath",
      "FilePath",
      "target_file",
      "TargetFile",
      "filename",
      "dest",
      "destination",
      "new_path",
      "newPath",
    ];
    for (const key of pathKeys) {
      const val = rec[key];
      if (typeof val === "string") {
        const norm = normalizeCandidateFilePath(val);
        if (norm) found.push(norm);
      }
    }
    for (const arrKey of ["files", "paths", "changedFiles", "modifiedFiles"]) {
      const arr = rec[arrKey];
      if (Array.isArray(arr)) {
        for (const entry of arr) {
          if (typeof entry === "string") {
            const norm = normalizeCandidateFilePath(entry);
            if (norm) found.push(norm);
          } else if (entry && typeof entry === "object") {
            const nested = (entry as Record<string, unknown>).path ?? (entry as Record<string, unknown>).filePath;
            if (typeof nested === "string") {
              const norm = normalizeCandidateFilePath(nested);
              if (norm) found.push(norm);
            }
          }
        }
      }
    }
    for (const patchKey of ["patch", "diff", "input"]) {
      const patchVal = rec[patchKey];
      if (typeof patchVal === "string" && (patchVal.includes("+++ ") || patchVal.includes("*** Update File:") || patchVal.includes("*** Add File:"))) {
        found.push(...extractPathsFromPatchText(patchVal));
      }
    }
  } else if (typeof input === "string") {
    found.push(...extractPathsFromPatchText(input));
  }

  return { paths: found, op };
}

function collectArtifactRefsFromPayload(payload: unknown, depth = 0): Array<{
  artifactId: string;
  mime: string;
  byteSize: number;
  filename?: string;
  downloadUrl?: string;
}> {
  if (depth > 5 || !payload || typeof payload !== "object") return [];
  const results: Array<{
    artifactId: string;
    mime: string;
    byteSize: number;
    filename?: string;
    downloadUrl?: string;
  }> = [];

  if (Array.isArray(payload)) {
    for (const item of payload) {
      results.push(...collectArtifactRefsFromPayload(item, depth + 1));
    }
    return results;
  }

  const obj = payload as Record<string, unknown>;
  const artifactId = typeof obj.artifactId === "string" ? obj.artifactId.trim() : "";
  const mime =
    typeof obj.mime === "string"
      ? obj.mime.trim()
      : typeof obj.mimeType === "string"
        ? obj.mimeType.trim()
        : "";
  const downloadUrl =
    typeof obj.downloadUrl === "string" && obj.downloadUrl.trim()
      ? obj.downloadUrl.trim()
      : typeof obj.url === "string" && obj.url.includes("/api/v1/artifacts/")
        ? obj.url.trim()
        : undefined;

  if (artifactId && (mime || downloadUrl)) {
    results.push({
      artifactId,
      mime: mime || "application/octet-stream",
      byteSize: typeof obj.byteSize === "number" && Number.isFinite(obj.byteSize) ? obj.byteSize : 0,
      ...(typeof obj.filename === "string" && obj.filename.trim() ? { filename: obj.filename.trim() } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
    });
    return results;
  }

  for (const key of ["artifacts", "artifact", "screenshot", "attachments", "media"]) {
    if (obj[key] !== undefined) {
      results.push(...collectArtifactRefsFromPayload(obj[key], depth + 1));
    }
  }
  return results;
}

function buildReportPreviewSnippet(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const prose: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(trimmed)) continue;
    const cleaned = trimmed
      .replace(/^[-*+>\d.]+\s+/, "")
      .replace(/[*_`~]/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();
    if (cleaned) {
      prose.push(cleaned);
      if (prose.join(" ").length >= 160) break;
    }
  }
  const joined = prose.join(" ");
  return joined.length > 160 ? `${joined.slice(0, 159)}…` : joined || "结构化 Markdown 报告";
}

/**
 * Generates a valid Workstream on-demand doc slug (`/^[a-z0-9][a-z0-9_-]{0,63}$/`).
 */
export function suggestDeliverableDocSlug(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  if (ascii && /^[a-z0-9]/.test(ascii)) {
    return ascii;
  }
  return `deliverable-${stableHash(title || "doc").slice(0, 8)}`;
}

/**
 * Pure, deterministic deliverables extractor scanning loaded rollover-chain events
 * with zero extra Hub round-trips.
 */
export function extractSessionDeliverables(
  events: readonly DurableEventRecord[],
): SessionDeliverable[] {
  const visuals: VisualDeliverable[] = [];
  const seenVisualSigs = new Set<string>();

  const mediaByKey = new Map<string, MediaDeliverable>();
  const fileByPath = new Map<string, FileDeliverable>();
  const reports: ReportDeliverable[] = [];
  const seenReportSigs = new Set<string>();

  const toolCallMetaById = new Map<string, { name: string; category?: string }>();
  let visualCounter = 0;

  for (const ev of events) {
    const payload =
      ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
        ? (ev.payload as Record<string, unknown>)
        : {};
    const turnIndex = typeof ev.turnIndex === "number" ? ev.turnIndex : 0;
    const sessionId = ev.sessionId;
    const createdAt = ev.createdAt;

    // 1. Collect Media & ArtifactRefs from any event payload
    const artifacts = collectArtifactRefsFromPayload(payload);
    for (const art of artifacts) {
      const dedupeKey = art.artifactId || art.downloadUrl || "";
      if (!dedupeKey) continue;
      const filename = art.filename || `artifact-${art.artifactId.slice(0, 10)}`;
      const mediaType = classifyMediaType(art.mime, filename);
      const existing = mediaByKey.get(dedupeKey);
      if (existing) {
        // Keep freshest signed URL and filename metadata
        if (art.downloadUrl) existing.downloadUrl = art.downloadUrl;
        if (art.filename && existing.filename.startsWith("artifact-")) {
          existing.filename = art.filename;
          existing.title = art.filename;
        }
      } else {
        mediaByKey.set(dedupeKey, {
          id: `media:${art.artifactId}`,
          kind: "media",
          title: filename,
          turnIndex,
          sessionId,
          createdAt,
          artifactId: art.artifactId,
          mime: art.mime,
          filename,
          byteSize: art.byteSize,
          ...(art.downloadUrl ? { downloadUrl: art.downloadUrl } : {}),
          mediaType,
        });
      }
    }

    // 2. Collect Touched Files from tool_call / tool_result / checkpoint
    if (ev.kind === "tool_call") {
      const callId = typeof payload.callId === "string" ? payload.callId : "";
      const name = typeof payload.name === "string" ? payload.name : "";
      const category = typeof payload.toolCategory === "string" ? payload.toolCategory : undefined;
      if (callId) toolCallMetaById.set(callId, { name, category });
      const { paths, op } = extractFilePathsFromToolInput(name, category, payload.input);
      for (const filePath of paths) {
        const existing = fileByPath.get(filePath);
        if (existing) {
          existing.opCount += 1;
          existing.turnIndex = turnIndex;
          existing.sessionId = sessionId;
          existing.createdAt = createdAt;
          if (!existing.operations.includes(op)) existing.operations.push(op);
        } else {
          const basename = filePath.split("/").pop() || filePath;
          fileByPath.set(filePath, {
            id: `file:${stableHash(filePath)}`,
            kind: "file",
            title: basename,
            filePath,
            opCount: 1,
            operations: [op],
            turnIndex,
            sessionId,
            createdAt,
          });
        }
      }
      continue;
    }

    if (ev.kind === "tool_result") {
      const callId = typeof payload.callId === "string" ? payload.callId : "";
      const meta = callId ? toolCallMetaById.get(callId) : undefined;
      const name = (typeof payload.name === "string" ? payload.name : meta?.name) ?? "";
      const category = typeof payload.toolCategory === "string" ? payload.toolCategory : meta?.category;
      const candidatePaths: string[] = [];
      for (const arrKey of ["modifiedFiles", "changedFiles", "files"]) {
        const arr = payload[arrKey];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === "string") {
              const norm = normalizeCandidateFilePath(item);
              if (norm) candidatePaths.push(norm);
            }
          }
        }
      }
      if (typeof payload.output === "string") {
        const outputPaths = extractPathsFromPatchText(payload.output);
        candidatePaths.push(...outputPaths);
      }
      if (candidatePaths.length === 0 && (category === "file_edit" || FILE_MUTATION_TOOL_RE.test(name))) {
        const res = extractFilePathsFromToolInput(name, category, payload);
        candidatePaths.push(...res.paths);
      }
      for (const filePath of candidatePaths) {
        const existing = fileByPath.get(filePath);
        if (existing) {
          existing.turnIndex = turnIndex;
          existing.sessionId = sessionId;
          existing.createdAt = createdAt;
          // Don't double-count if tool_call already recorded this turn; only increment if new turn
          if (!existing.operations.includes("edit")) existing.operations.push("edit");
        } else {
          const basename = filePath.split("/").pop() || filePath;
          fileByPath.set(filePath, {
            id: `file:${stableHash(filePath)}`,
            kind: "file",
            title: basename,
            filePath,
            opCount: 1,
            operations: ["edit"],
            turnIndex,
            sessionId,
            createdAt,
          });
        }
      }
      continue;
    }

    if (ev.kind === "checkpoint") {
      const cpPaths: string[] = [];
      for (const arrKey of ["files", "changedFiles", "paths"]) {
        const arr = payload[arrKey];
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (typeof item === "string") {
              const norm = normalizeCandidateFilePath(item);
              if (norm) cpPaths.push(norm);
            }
          }
        }
      }
      for (const filePath of cpPaths) {
        const existing = fileByPath.get(filePath);
        if (existing) {
          existing.opCount += 1;
          existing.turnIndex = turnIndex;
          existing.sessionId = sessionId;
          existing.createdAt = createdAt;
          if (!existing.operations.includes("checkpoint")) existing.operations.push("checkpoint");
        } else {
          const basename = filePath.split("/").pop() || filePath;
          fileByPath.set(filePath, {
            id: `file:${stableHash(filePath)}`,
            kind: "file",
            title: basename,
            filePath,
            opCount: 1,
            operations: ["checkpoint"],
            turnIndex,
            sessionId,
            createdAt,
          });
        }
      }
      continue;
    }

    // 3. Collect Visuals (mermaid / svg / nous-visual) & Structured Reports from assistant_final
    if (ev.kind === "assistant_final") {
      const markdown =
        typeof payload.finalText === "string"
          ? payload.finalText
          : typeof payload.text === "string"
            ? payload.text
            : "";
      if (!markdown.trim()) continue;

      // 3a. Extract fenced visual blocks
      VISUAL_BLOCK_RE.lastIndex = 0;
      for (const match of markdown.matchAll(VISUAL_BLOCK_RE)) {
        const rawLang = (match[1] ?? "").toLowerCase();
        const language: VisualLanguage =
          rawLang === "mermaid" ? "mermaid" : rawLang === "svg" ? "svg" : "nous-visual";
        const fenceTitle = (match[2] ?? "").trim();
        const source = (match[3] ?? "").trim();
        if (!source) continue;

        const sig = `${language}:${stableHash(source.replace(/\s+/g, " ").trim())}`;
        if (seenVisualSigs.has(sig)) continue;
        seenVisualSigs.add(sig);

        visualCounter += 1;
        const headingTitle = findPrecedingHeading(markdown, match.index ?? 0);
        const title = fenceTitle || headingTitle || defaultVisualTitle(language, source, visualCounter);
        const fenceLang = language === "nous-visual" ? "nous-visual" : language;
        const markdownPayload = `# ${title}\n\n\`\`\`${fenceLang}\n${source}\n\`\`\`\n`;

        visuals.push({
          id: `visual:${sig}`,
          kind: "visual",
          title,
          language,
          source,
          markdownPayload,
          turnIndex,
          sessionId,
          createdAt,
        });
      }

      // 3b. Detect substantial structured Markdown reports (>= 30 lines AND >= 2 ##/### headings)
      const lines = markdown.replace(/\r\n/g, "\n").split("\n");
      const h2h3Matches = markdown.match(/^#{2,3}\s+\S/gm) ?? [];
      if (lines.length >= 30 && h2h3Matches.length >= 2) {
        const reportSig = stableHash(markdown.trim());
        if (!seenReportSigs.has(reportSig)) {
          seenReportSigs.add(reportSig);
          const firstHeadingMatch = /^#{1,3}\s+(.+)$/m.exec(markdown);
          const title =
            (firstHeadingMatch ? cleanMarkdownTitle(firstHeadingMatch[1]!) : "") ||
            `Turn #${turnIndex} 结构化报告`;
          reports.push({
            id: `report:${reportSig}`,
            kind: "report",
            title,
            markdown,
            previewSnippet: buildReportPreviewSnippet(markdown),
            lineCount: lines.length,
            headingCount: h2h3Matches.length,
            turnIndex,
            sessionId,
            createdAt,
          });
        }
      }
    }
  }

  // Deterministic ordering: newest / most prominent first by kind grouping or chronological reverse
  const all: SessionDeliverable[] = [
    ...visuals,
    ...reports,
    ...Array.from(mediaByKey.values()),
    ...Array.from(fileByPath.values()),
  ];

  // Sort by createdAt descending, tie-breaking by turnIndex descending then id for full determinism
  all.sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (b.turnIndex !== a.turnIndex) return b.turnIndex - a.turnIndex;
    return a.id.localeCompare(b.id);
  });

  return all;
}
