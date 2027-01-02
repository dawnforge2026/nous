import { Fragment, useMemo } from "react";
import { FileCode2, FolderKanban, Server } from "lucide-react";
import {
  formatNodeDisplay,
  type BotSummary,
  type NodeSummary,
} from "../../lib/api.js";

export type UserMentionSegment =
  | { kind: "text"; text: string }
  | {
      kind: "bot";
      raw: string;
      bot: BotSummary;
      matchedBy: "slug" | "name";
    }
  | {
      kind: "workstream";
      raw: string;
      title: string;
    }
  | {
      kind: "node";
      raw: string;
      label: string;
    }
  | {
      kind: "file";
      raw: string;
      filePath: string;
    };

export interface UserMentionRenderContext {
  bots?: readonly BotSummary[];
  nodeById?: ReadonlyMap<string, NodeSummary>;
  onOpenFile?: (filePath: string) => void;
}

export function areUserMentionContextsEqual(
  a?: UserMentionRenderContext | null,
  b?: UserMentionRenderContext | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.bots === b.bots &&
    a.nodeById === b.nodeById &&
    a.onOpenFile === b.onOpenFile
  );
}

/**
 * Leading boundary check matching `detectActiveMentionQuery` in `ConversationComposer.tsx`
 * so email addresses (`user@example.com`, `foo.bar@domain.org`) never falsely match.
 */
const VALID_MENTION_PREFIX_RE = /[\s([{"'，。、；：（【「『《“‘]/;

const HARD_TRAILING_BOUNDARY_RE = /[\s,;!?)\]}"'，。、；：！？）】」』》”’]/;
const TOKEN_STOP_CHAR_RE =
  /[\s`<>()[\]{}"'，。、；：！？（）【】「」『』《》“”‘’,;!?]/;
const TRAILING_PUNCT_TRIM_RE = /[.,;:!?)\]}"'，。、；：！？）】」』》”’]+$/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

const DISALLOWED_FILE_SCHEMES_RE =
  /^(?:https?|mailto|javascript|data|vbscript|blob|tel|nous-visual|nous-app|tauri|about|ftp):/i;

const KNOWN_ROOT_FILENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "cargo.toml",
  "cargo.lock",
  "readme.md",
  "agents.md",
  "claude.md",
  "soul.md",
  "invariants.md",
  "skill.md",
  "dockerfile",
  "makefile",
  "license",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  ".gitignore",
  ".env.example",
  "vite.config.ts",
  "vitest.config.ts",
]);

const REL_DOT_SLASH_FILE_RE =
  /^\.\/(?:[a-zA-Z0-9._@-]+\/)*[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}(?:(?:#L\d+(?:-L?\d+)?)|(?::\d+(?:(?::\d+)|(?:-\d+))?))?$/;

const SLASH_PATH_FILE_RE =
  /^(?:\/)?(?:[a-zA-Z0-9._@-]+\/)+[a-zA-Z0-9._@-]+\.[a-zA-Z0-9]{1,12}(?:(?:#L\d+(?:-L?\d+)?)|(?::\d+(?:(?::\d+)|(?:-\d+))?))?$/;

const SLASH_KNOWN_BASENAME_RE =
  /^(?:\.\/|\/)?(?:[a-zA-Z0-9._@-]+\/)+([a-zA-Z0-9._-]+)$/;

interface BotCandidate {
  key: string;
  keyLower: string;
  bot: BotSummary;
  matchedBy: "slug" | "name";
}

function buildSortedBotCandidates(bots?: readonly BotSummary[]): BotCandidate[] {
  if (!bots || bots.length === 0) return [];
  const candidates: BotCandidate[] = [];
  for (const bot of bots) {
    const slug = bot.slug?.trim();
    const name = bot.name?.trim();
    if (slug) {
      candidates.push({
        key: slug,
        keyLower: slug.toLowerCase(),
        bot,
        matchedBy: "slug",
      });
    }
    if (name && (!slug || name.toLowerCase() !== slug.toLowerCase())) {
      candidates.push({
        key: name,
        keyLower: name.toLowerCase(),
        bot,
        matchedBy: "name",
      });
    }
  }
  // Longest match first so overlapping names/slugs (e.g. "coder-pro" vs "coder") resolve accurately.
  candidates.sort((a, b) => {
    if (b.key.length !== a.key.length) return b.key.length - a.key.length;
    if (a.matchedBy !== b.matchedBy) return a.matchedBy === "slug" ? -1 : 1;
    return 0;
  });
  return candidates;
}

function isBotMentionTrailingBoundary(
  text: string,
  end: number,
  candidateKey: string,
): boolean {
  if (end >= text.length) return true;
  const next = text[end]!;
  if (HARD_TRAILING_BOUNDARY_RE.test(next)) return true;
  if (next === ":") {
    return end + 1 >= text.length || /\s/.test(text[end + 1]!);
  }
  if (next === ".") {
    return (
      end + 1 >= text.length ||
      HARD_TRAILING_BOUNDARY_RE.test(text[end + 1]!)
    );
  }
  if (/[A-Za-z0-9]$/.test(candidateKey) && CJK_CHAR_RE.test(next)) {
    return true;
  }
  return false;
}

function extractRawTokenAfterPrefix(text: string, start: number): {
  trimmed: string;
  endIndex: number;
} | null {
  let cursor = start;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (TOKEN_STOP_CHAR_RE.test(ch)) break;
    cursor += 1;
  }
  const rawToken = text.slice(start, cursor);
  if (!rawToken) return null;
  const trimmed = rawToken.replace(TRAILING_PUNCT_TRIM_RE, "");
  if (!trimmed) return null;
  return {
    trimmed,
    endIndex: start + trimmed.length,
  };
}

function isRecognizedFilePathToken(candidate: string): boolean {
  if (!candidate || candidate.length > 512) return false;
  if (DISALLOWED_FILE_SCHEMES_RE.test(candidate)) return false;
  if (candidate.startsWith("//") || candidate.includes("\\")) return false;

  const basePath = candidate
    .replace(/#L\d+(?:-L?\d+)?$/i, "")
    .replace(/:\d+(?:(?::\d+)|(?:-\d+))?$/, "");
  if (!basePath) return false;

  const segments = basePath.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "..")) return false;

  if (REL_DOT_SLASH_FILE_RE.test(candidate)) return true;
  if (SLASH_PATH_FILE_RE.test(candidate)) return true;
  if (KNOWN_ROOT_FILENAMES.has(basePath.toLowerCase())) return true;

  const slashKnown = SLASH_KNOWN_BASENAME_RE.exec(basePath);
  if (slashKnown?.[1] && KNOWN_ROOT_FILENAMES.has(slashKnown[1].toLowerCase())) {
    return true;
  }
  return false;
}

interface ProtectedChunk {
  protected: boolean;
  text: string;
}

/**
 * Splits plain-text content into code-protected chunks (fenced code blocks and backtick
 * inline code spans) vs normal prose so mentions inside code are never transformed even
 * when `renderAsMarkdown` is false.
 */
function splitProtectedCodeSpans(text: string): ProtectedChunk[] {
  if (!text.includes("`")) {
    return [{ protected: false, text }];
  }

  const chunks: ProtectedChunk[] = [];
  let plainStart = 0;
  let i = 0;

  const pushPlain = (end: number) => {
    if (end > plainStart) {
      chunks.push({ protected: false, text: text.slice(plainStart, end) });
    }
  };

  while (i < text.length) {
    // 1. Fenced code block at start-of-string or start-of-line (up to 3 leading spaces)
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart) {
      let spaces = 0;
      while (spaces < 3 && text[i + spaces] === " ") spaces += 1;
      let ticks = 0;
      while (text[i + spaces + ticks] === "`") ticks += 1;
      if (ticks >= 3) {
        // CommonMark: backtick fence info string cannot contain backticks on the opening line
        const lineEndIdx = text.indexOf("\n", i + spaces + ticks);
        const info =
          lineEndIdx === -1
            ? text.slice(i + spaces + ticks)
            : text.slice(i + spaces + ticks, lineEndIdx);
        if (!info.includes("`")) {
          let closeEnd = text.length;
          if (lineEndIdx !== -1) {
            let scan = lineEndIdx + 1;
            while (scan < text.length) {
              const nextNl = text.indexOf("\n", scan);
              const lineEnd = nextNl === -1 ? text.length : nextNl;
              const line = text.slice(scan, lineEnd).replace(/\r$/, "");
              const trimmedLine = line.replace(/^[ ]{0,3}/, "").replace(/[ \t]+$/, "");
              if (
                trimmedLine.length >= ticks &&
                /^`+$/.test(trimmedLine)
              ) {
                closeEnd = nextNl === -1 ? text.length : nextNl + 1;
                break;
              }
              if (nextNl === -1) break;
              scan = nextNl + 1;
            }
          }
          pushPlain(i);
          chunks.push({ protected: true, text: text.slice(i, closeEnd) });
          i = closeEnd;
          plainStart = i;
          continue;
        }
      }
    }

    // 2. Inline backtick code span (`code` or ``code``)
    if (text[i] === "`") {
      let tickLen = 0;
      while (text[i + tickLen] === "`") tickLen += 1;
      const openEnd = i + tickLen;

      // Search for a matching closing run of exact length `tickLen` before a blank line
      let search = openEnd;
      let matchEnd = -1;
      while (search < text.length) {
        if (
          text[search] === "\n" &&
          (text[search + 1] === "\n" ||
            (text[search + 1] === "\r" && text[search + 2] === "\n"))
        ) {
          break;
        }
        if (text[search] === "`") {
          let run = 0;
          while (text[search + run] === "`") run += 1;
          if (run === tickLen) {
            matchEnd = search + run;
            break;
          }
          search += run;
          continue;
        }
        search += 1;
      }

      if (matchEnd !== -1) {
        pushPlain(i);
        chunks.push({ protected: true, text: text.slice(i, matchEnd) });
        i = matchEnd;
        plainStart = i;
        continue;
      }
      // Unclosed backtick run: treat as ordinary text
      i = openEnd;
      continue;
    }

    i += 1;
  }

  pushPlain(text.length);
  return chunks;
}

function parseUnprotectedMentions(
  text: string,
  botCandidates: readonly BotCandidate[],
): UserMentionSegment[] {
  if (!text || !text.includes("@")) {
    return text ? [{ kind: "text", text }] : [];
  }

  const textLower = text.toLowerCase();
  const segments: UserMentionSegment[] = [];
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      const slice = text.slice(plainStart, end);
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === "text") {
        prev.text += slice;
      } else {
        segments.push({ kind: "text", text: slice });
      }
    }
  };

  while (i < text.length) {
    if (text[i] !== "@") {
      i += 1;
      continue;
    }

    // Strict leading boundary guard (blocks emails like user@example.com)
    if (i > 0 && !VALID_MENTION_PREFIX_RE.test(text[i - 1]!)) {
      i += 1;
      continue;
    }

    const afterAt = i + 1;

    // 1. @workstream:<title>
    if (textLower.startsWith("workstream:", afterAt)) {
      const extracted = extractRawTokenAfterPrefix(
        text,
        afterAt + "workstream:".length,
      );
      if (extracted) {
        flushPlain(i);
        segments.push({
          kind: "workstream",
          raw: text.slice(i, extracted.endIndex),
          title: extracted.trimmed,
        });
        i = extracted.endIndex;
        plainStart = i;
        continue;
      }
    }

    // 2. @node:<label>
    if (textLower.startsWith("node:", afterAt)) {
      const extracted = extractRawTokenAfterPrefix(text, afterAt + "node:".length);
      if (extracted) {
        flushPlain(i);
        segments.push({
          kind: "node",
          raw: text.slice(i, extracted.endIndex),
          label: extracted.trimmed,
        });
        i = extracted.endIndex;
        plainStart = i;
        continue;
      }
    }

    // 3. @bot (case-insensitive, longest match first across slug & name)
    let matchedBot: BotCandidate | null = null;
    for (let cIdx = 0; cIdx < botCandidates.length; cIdx++) {
      const candidate = botCandidates[cIdx]!;
      const endPos = afterAt + candidate.key.length;
      if (
        endPos <= text.length &&
        textLower.startsWith(candidate.keyLower, afterAt) &&
        isBotMentionTrailingBoundary(text, endPos, candidate.key)
      ) {
        matchedBot = candidate;
        break;
      }
    }
    if (matchedBot) {
      const endPos = afterAt + matchedBot.key.length;
      flushPlain(i);
      segments.push({
        kind: "bot",
        raw: text.slice(i, endPos),
        bot: matchedBot.bot,
        matchedBy: matchedBot.matchedBy,
      });
      i = endPos;
      plainStart = i;
      continue;
    }

    // 4. @<filePath>
    const fileCandidate = extractRawTokenAfterPrefix(text, afterAt);
    if (fileCandidate && isRecognizedFilePathToken(fileCandidate.trimmed)) {
      flushPlain(i);
      segments.push({
        kind: "file",
        raw: text.slice(i, fileCandidate.endIndex),
        filePath: fileCandidate.trimmed,
      });
      i = fileCandidate.endIndex;
      plainStart = i;
      continue;
    }

    // Unmatched @token: leave untouched as plain text
    i += 1;
  }

  flushPlain(text.length);
  return segments;
}

/**
 * Parses user message text into plain-text and typed `@mention` segments (`bot`, `workstream`,
 * `node`, `file`) while strictly protecting emails, code spans/blocks, and unknown `@tokens`.
 */
export function parseUserMessageMentions(
  text: string,
  options?: {
    bots?: readonly BotSummary[];
    protectCodeSpans?: boolean;
  },
): UserMentionSegment[] {
  if (!text) return [];
  if (!text.includes("@")) return [{ kind: "text", text }];

  const botCandidates = buildSortedBotCandidates(options?.bots);
  const protectCodeSpans = options?.protectCodeSpans !== false;

  if (!protectCodeSpans) {
    return parseUnprotectedMentions(text, botCandidates);
  }

  const chunks = splitProtectedCodeSpans(text);
  const result: UserMentionSegment[] = [];
  for (const chunk of chunks) {
    if (chunk.protected) {
      const prev = result[result.length - 1];
      if (prev && prev.kind === "text") {
        prev.text += chunk.text;
      } else {
        result.push({ kind: "text", text: chunk.text });
      }
    } else {
      const parsed = parseUnprotectedMentions(chunk.text, botCandidates);
      for (const seg of parsed) {
        const prev = result[result.length - 1];
        if (seg.kind === "text" && prev && prev.kind === "text") {
          prev.text += seg.text;
        } else {
          result.push(seg);
        }
      }
    }
  }
  return result;
}

/**
 * Formats the hover tooltip for a `@bot` mention pill:
 * full display name, slug (if present), and online/offline node status (when resolved).
 */
export function buildBotMentionTitle(
  bot: BotSummary,
  nodeById?: ReadonlyMap<string, NodeSummary>,
): string {
  const parts: string[] = [];
  const displayName = bot.name?.trim() || bot.slug?.trim() || bot.id;
  parts.push(displayName);
  const slug = bot.slug?.trim();
  if (slug) {
    parts.push(`@${slug}`);
  }
  if (nodeById && bot.defaultNodeId) {
    const node = nodeById.get(bot.defaultNodeId);
    if (node) {
      const statusLabel = node.status === "online" ? "在线" : "离线";
      parts.push(`${formatNodeDisplay(node)} (${statusLabel})`);
    }
  }
  return parts.join(" · ");
}

export interface UserMentionTextProps {
  text: string;
  bots?: readonly BotSummary[];
  nodeById?: ReadonlyMap<string, NodeSummary>;
  onOpenFile?: (filePath: string) => void;
  /** True in plain-text mode to protect inline backtick code spans & fenced blocks. */
  protectCodeSpans?: boolean;
}

export function UserMentionText({
  text,
  bots,
  nodeById,
  onOpenFile,
  protectCodeSpans = true,
}: UserMentionTextProps) {
  const segments = useMemo(
    () => parseUserMessageMentions(text, { bots, protectCodeSpans }),
    [text, bots, protectCodeSpans],
  );

  if (segments.length === 1 && segments[0]!.kind === "text") {
    return <>{segments[0]!.text}</>;
  }

  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return <Fragment key={idx}>{seg.text}</Fragment>;
        }
        if (seg.kind === "bot") {
          const displayName = seg.bot.name?.trim() || seg.bot.slug?.trim() || seg.raw.slice(1);
          const monogram = displayName.slice(0, 1).toUpperCase();
          const tooltip = buildBotMentionTitle(seg.bot, nodeById);
          return (
            <span
              key={idx}
              className="nous-mention-chip nous-mention-chip--bot"
              data-testid="user-mention-chip"
              data-mention-kind="bot"
              data-mention-bot-id={seg.bot.id}
              data-mention-raw={seg.raw}
              title={tooltip}
            >
              <span className="nous-mention-bot-avatar" aria-hidden="true">
                {monogram}
              </span>
              <span className="nous-mention-label">@{displayName}</span>
            </span>
          );
        }
        if (seg.kind === "workstream") {
          return (
            <span
              key={idx}
              className="nous-mention-chip nous-mention-chip--workstream"
              data-testid="user-mention-chip"
              data-mention-kind="workstream"
              data-mention-raw={seg.raw}
              title={`需求：${seg.title}`}
            >
              <FolderKanban size={11.5} className="nous-mention-icon" aria-hidden="true" />
              <span className="nous-mention-prefix">@workstream:</span>
              <span className="nous-mention-label">{seg.title}</span>
            </span>
          );
        }
        if (seg.kind === "node") {
          return (
            <span
              key={idx}
              className="nous-mention-chip nous-mention-chip--node"
              data-testid="user-mention-chip"
              data-mention-kind="node"
              data-mention-raw={seg.raw}
              title={`节点：${seg.label}`}
            >
              <Server size={11.5} className="nous-mention-icon" aria-hidden="true" />
              <span className="nous-mention-prefix">@node:</span>
              <span className="nous-mention-label">{seg.label}</span>
            </span>
          );
        }
        // seg.kind === "file"
        if (onOpenFile) {
          return (
            <button
              key={idx}
              type="button"
              className="nous-mention-chip nous-mention-chip--file nous-mention-chip--interactive"
              data-testid="user-mention-chip"
              data-mention-kind="file"
              data-mention-file-path={seg.filePath}
              data-mention-raw={seg.raw}
              title={`在右侧「文件」面板预览 ${seg.filePath}`}
              aria-label={`预览文件 ${seg.filePath}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenFile(seg.filePath);
              }}
            >
              <FileCode2 size={11.5} className="nous-mention-icon" aria-hidden="true" />
              <span className="nous-mention-prefix">@</span>
              <span className="nous-mention-label mono">{seg.filePath}</span>
            </button>
          );
        }
        return (
          <span
            key={idx}
            className="nous-mention-chip nous-mention-chip--file"
            data-testid="user-mention-chip"
            data-mention-kind="file"
            data-mention-file-path={seg.filePath}
            data-mention-raw={seg.raw}
            title={seg.filePath}
          >
            <FileCode2 size={11.5} className="nous-mention-icon" aria-hidden="true" />
            <span className="nous-mention-prefix">@</span>
            <span className="nous-mention-label mono">{seg.filePath}</span>
          </span>
        );
      })}
    </>
  );
}
