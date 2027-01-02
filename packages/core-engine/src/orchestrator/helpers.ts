import { createHash } from "node:crypto";
import {
  EffortLevelSchema,
  reconcileEffortAgainstChoices,
  roundUsd,
  type EffortLevel,
  type ObservatoryUnpricedTokens,
  type PermissionLevel,
} from "@nous/protocol";
import { resolveDefaultContextWindowTokens } from "../continuity.js";
import type { CoreDatabase } from "../database.js";
import {
  DEFAULT_LONG_CONTEXT_ROLLOVER_HARD_STEPS,
  DEFAULT_LONG_CONTEXT_ROLLOVER_SOFT_WARN_STEPS,
  DEFAULT_STANDARD_ROLLOVER_HARD_STEPS,
  DEFAULT_STANDARD_ROLLOVER_SOFT_WARN_STEPS,
  LONG_CONTEXT_WINDOW_THRESHOLD_TOKENS,
  type RolloverStepLimits,
  type SessionRecord,
} from "./types.js";

const PERMISSION_RANK: Record<PermissionLevel, number> = { L0: 0, L1: 1, L2: 2 };

export function narrowPermissionLevel(
  requested: PermissionLevel | undefined,
  policyCeiling: PermissionLevel,
): PermissionLevel {
  if (!requested) return policyCeiling;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[policyCeiling] ? requested : policyCeiling;
}

/**
 * Normalizes a workspace or worktree path for equality comparison using the target execution
 * node's OS platform (never the Hub host's `process.platform`).
 * Case-folds only when the target execution node runs on `"win32"` or `"darwin"`.
 */
export function normalizeComparableWorkspacePath(
  raw: string,
  platform?: string | null,
): string {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedPlatform = typeof platform === "string" ? platform.trim().toLowerCase() : "";
  return normalizedPlatform === "win32" || normalizedPlatform === "darwin"
    ? normalized.toLowerCase()
    : normalized;
}

const PARENTHETICAL_EXEC_NOTE_START_RE =
  /[（(]\s*(?:执行说明|Execution\s+(?:note|instructions?))\s*[:：]/gi;

/**
 * Strips parenthetical execution note blocks (`（执行说明：...）`, `(Execution note: ...)`)
 * using balanced parenthesis scanning so nested ASCII/fullwidth parentheses inside the note
 * never truncate early and leak trailing boilerplate into session previews.
 * Unclosed trailing execution notes are stripped to end-of-string.
 */
function stripBalancedParentheticalExecutionNotes(input: string): string {
  let out = "";
  let cursor = 0;
  PARENTHETICAL_EXEC_NOTE_START_RE.lastIndex = 0;

  while (cursor < input.length) {
    PARENTHETICAL_EXEC_NOTE_START_RE.lastIndex = cursor;
    const match = PARENTHETICAL_EXEC_NOTE_START_RE.exec(input);
    if (!match) {
      out += input.slice(cursor);
      break;
    }

    const start = match.index;
    out += input.slice(cursor, start);

    // Scan forward from the opening '(' / '（' with balanced parenthesis depth tracking.
    let depth = 0;
    let end = input.length;
    for (let i = start; i < input.length; i += 1) {
      const ch = input[i];
      if (ch === "(" || ch === "（") {
        depth += 1;
      } else if (ch === ")" || ch === "）") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }

    out += " ";
    cursor = end;
  }

  return out;
}

/**
 * Strips protocol/bridge wrappers, `<card ...>` / `<forwarded_messages>` / `<p>` / `<br>` tags,
 * HTML comments (`<!-- ... -->`), routing tags (`[TIER:*]`, `[turn:...]`, `[CHILD_REPORT ...]`),
 * bracketed quote headers, execution notes (including nested parentheses), and markdown syntax to
 * produce a clean human-readable preview.
 * Strictly platform-agnostic (zero IM-channel or OS conditionals).
 */
export function cleanSessionPreviewText(raw: string): string {
  if (!raw) return "";
  let s = raw.replace(/\r\n/g, "\n");
  // Strip fenced inline visual blocks (closed and unclosed trailing) BEFORE generic cleanup
  s = s.replace(/```\s*(?:nous-visual|html-visual)[^\n]*\n[\s\S]*?```/gi, "[可视化卡片]");
  s = s.replace(/```\s*(?:nous-visual|html-visual)[\s\S]*$/gi, "[可视化卡片]");
  // Remove HTML comment payloads (e.g. <!-- OUTBOUND_DRAFT {...} -->)
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  // Remove common raw XML/HTML wrapper tags while preserving generic type parameters like Array<T>
  s = s.replace(/<\/?card(?:\s+[^>]*)?>/gi, " ");
  s = s.replace(/<\/?forwarded_messages?(?:\s+[^>]*)?>/gi, "\n");
  s = s.replace(/<\/?(?:quote|quoted_message|reply_to)(?:\s+[^>]*)?>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/p(?:\s+[^>]*)?>/gi, "\n");
  s = s.replace(/(?<![A-Za-z0-9_$])<p(?:\s+[^>]*)?>/gi, "\n");
  // Remove trailing or inline execution instruction parenthetical blocks (balanced nested parens)
  s = stripBalancedParentheticalExecutionNotes(s);
  s = s.replace(/(?:^|\n)\s*(?:执行说明|Execution\s+(?:note|instructions?))\s*[:：][\s\S]*$/gi, "");
  // Strip repeated leading routing / tier / turn / child-report / quote / bridge header tags
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*\[TIER:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[turn:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[CHILD_REPORT[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[SCHEDULED_WAKEUP[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[DECISION_ANSWERED[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[From\s+[^\]]+\]\s*[:：]?\s*/i, "");
    s = s.replace(
      /^\s*\[(?:Quote|Quoted|Reply(?:\s+to)?|Replying\s+to|Forwarded(?:\s+from)?)\b[^\]]*\]\s*[:：]?\s*/i,
      "",
    );
    s = s.replace(/^\s*【(?:引用|回复|转发)[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[(?:引用|回复|转发)[^\]]*\]\s*[:：]?\s*/u, "");
  }
  // Also strip inline machine markers (`[TIER:*]`, `[turn:*]`) that appeared mid-prefix after tags
  s = s.replace(/\[(?:TIER|turn):[^\]]*\]/gi, " ");
  // Strip markdown code fences, links, inline emphasis, and leading heading/list punctuation
  s = s.replace(/```[a-zA-Z0-9_-]*\n?/g, " ");
  s = s.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  s = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      if (/^\[OPTIONS\s*[:：][^\]\n]*\]$/i.test(l)) {
        return "";
      }
      let lp = "";
      while (lp !== l) {
        lp = l;
        l = l.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
        l = l.replace(/^\s*(?:[#>*+-]+|\d+\.)\s+/, "");
      }
      return l.trim();
    })
    .filter((line) => line.length > 0)
    .join("\n");
  // Word-boundary-safe inline markdown cleanup: strip backticks and paired emphasis markers
  // while strictly preserving intra-word underscores (e.g. feature_build_1a2b3c) and path tildes (~/.local/bin/nous).
  s = s.replace(/`+/g, "");
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  s = s.replace(/\*(?!\s)([^*\n]+?)(?<!\s)\*/g, "$1");
  s = s.replace(/~~([^~\n]+)~~/g, "$1");
  s = s.replace(/(?<!\w)__([^_\n]+)__(?!\w)/g, "$1");
  s = s.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  return s.replace(/[ \t]+/g, " ").trim();
}

export function formatSessionPreviewText(raw: string | null | undefined, maxChars = 120): string | null {
  if (!raw) return null;
  const cleaned = cleanSessionPreviewText(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Sanitizes a raw prompt or title candidate by stripping machine wrappers (`<card title="...">`,
 * `[TIER:*]`, `[turn:...]`, `【来自...】` bridge headers, HTML comments, markdown syntax) into a
 * single readable line. Falls back to `<card title="...">` attribute when card inner body is empty.
 */
export function sanitizeSessionTitle(raw: string, maxChars?: number): string {
  if (!raw) return "";
  const cardTitleMatch = /<card\b[^>]*\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(raw);
  const fallbackCardTitle = (cardTitleMatch?.[1] ?? cardTitleMatch?.[2] ?? "").trim();

  const cleaned = cleanSessionPreviewText(raw);
  const firstLine = cleaned
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  let compact = firstLine ? firstLine.replace(/\s+/g, " ").trim() : "";

  if (!compact && fallbackCardTitle) {
    compact = cleanSessionPreviewText(fallbackCardTitle).replace(/\s+/g, " ").trim();
  }
  if (!compact) return "";
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && compact.length > maxChars) {
    return `${compact.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return compact;
}

export function deriveAutoSessionTitle(prompt: string, maxChars = 36): string | null {
  if (/^\s*\[CHILD_REPORT\b/i.test(prompt)) {
    return null;
  }
  const compact = sanitizeSessionTitle(prompt, maxChars);
  return compact || null;
}

/**
 * Collapses noisy raw shell commands, raw file paths, and multi-line scripts into canonical,
 * single-line Observatory tool categories (max 48 chars) while preserving clean tool identifiers.
 */
export function normalizeObservatoryToolName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || /^tool$/i.test(trimmed)) return "Unknown Tool";

  const hasNewline = /[\r\n]/.test(trimmed);
  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  // Strip optional provider-rendered leading "Run " prefix before MCP/Subagent/Plan/File/Search classification
  const stripped = singleLine.replace(/^run\s+/i, "").trim();

  // MCP tool naming patterns: mcp__server__tool, mcp:server:tool, or nous_*
  const mcpDouble = /^mcp__((?:[^_]|_(?!_))+)__(.+)$/i.exec(stripped);
  if (mcpDouble?.[2]) {
    const label = `MCP: ${mcpDouble[2].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  const mcpColon = /^mcp:([^:]+):(.+)$/i.exec(stripped);
  if (mcpColon?.[2]) {
    const label = `MCP: ${mcpColon[2].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  if (/^nous_[a-z0-9_]+$/i.test(stripped)) {
    const label = `MCP: ${stripped}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }
  const mcpSlash = /^(?:nous[-_]hub(?:[-_][a-z0-9]{4,24})?|mcp)[/:](.+)$/i.exec(stripped);
  if (mcpSlash?.[1]) {
    const label = `MCP: ${mcpSlash[1].trim()}`;
    return label.length <= 48 ? label : `${label.slice(0, 47).trimEnd()}…`;
  }

  // Provider-native subagent orchestration tools
  if (
    /^(?:(?:[^\s:/]+[:/])*)?(?:invoke_subagent|spawn_subagent|launch_subagent|manage_subagents|define_subagent|subagent|swarm)(?:\s*\(.*\)|\s*[:：].*)?$/i.test(
      stripped,
    ) ||
    /^(?:Agent|Task)$/.test(stripped) ||
    /(?:^|[:/__])(?:claude_agent|agent_task)$/i.test(stripped)
  ) {
    return "Subagent";
  }

  // Plan / task-list update tools
  if (
    /^(?:update_plan|write_todos|todo_write|todowrite|set_plan|plan_update|create_plan|manage_plan|update_steps)$/i.test(
      stripped,
    )
  ) {
    return "Plan";
  }

  if (
    /^(?:read_file|read|view_file|readfile|file_read|view_file_outline|view_code_item)$/i.test(stripped) ||
    /^(?:read|view|open|inspect)(?:\s*[:：]|\s+)\S+/i.test(stripped)
  ) {
    return "Read File";
  }

  if (
    /^(?:edit_file|write_file|write|edit|replace_file_content|multi_replace_file_content|apply_patch|patch|writefile|editfile|write_to_file|create_file|delete_file)$/i.test(
      stripped,
    ) ||
    /^(?:edit|write|update|create|modify|patch|delete|remove)(?:\s*[:：]|\s+)\S+/i.test(stripped)
  ) {
    return "Edit File";
  }

  if (
    /^(?:grep_search|grep|find_by_name|glob|list_dir|search_files|ripgrep|find_files|tool_search|search)$/i.test(stripped) ||
    /^(?:grep_search|find_by_name|glob|search_files|ripgrep|list_dir|find_files|tool_search)(?:\s*[:：]|\s+)\S+/i.test(stripped) ||
    /^(?:grep|find|search|list)(?:\s*[:：])\s*\S+/i.test(stripped)
  ) {
    return "Search";
  }

  // Raw multi-line scripts or shell invocations
  if (
    hasNewline ||
    /^(?:bash|sh|zsh|shell|execute|exec|terminal|run_command|run_shell_command|command)$/i.test(singleLine) ||
    /^(?:terminal|shell|run|exec|execute|command)\s*[:：]\s*\S+/i.test(singleLine) ||
    /^(?:\/bin\/(?:ba|z)?sh|sh|bash|zsh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?|terminal|shell|run|exec|execute)\s+/i.test(
      singleLine,
    ) ||
    /^(?:\.{1,2}\/|\/(?:usr\/(?:local\/)?bin|bin|sbin)\/)\S+\s+/.test(singleLine) ||
    /^[A-Z_][A-Z0-9_]*=\S*\s+/i.test(singleLine) ||
    /^(?:env|sudo|nohup|timeout|cd|git|gh|pnpm|npm|yarn|npx|bun|deno|ls|cat|rg|fd|ag|grep|find|tree|curl|wget|python3?|pip3?|uv|pytest|node|tsc|tsx|vitest|jest|vite|esbuild|make|cmake|go|rustc|cargo|swift|xcodebuild|ruby|php|java|javac|mvn|gradle|dotnet|mkdir|rm|cp|mv|touch|ln|echo|printf|export|set|unset|chmod|chown|tar|zip|unzip|ssh|scp|rsync|docker|kubectl|helm|sed|awk|head|tail|wc|sort|uniq|xargs|jq|sqlite3|psql|mysql|redis-cli|ps|lsof|kill|pkill|df|du|uname|which|date|whoami|test)\s+/i.test(
      singleLine,
    ) ||
    /(?:&&|\|\||\$\(|<<|;\s*\w|\|\s*\w)/.test(singleLine)
  ) {
    return "Shell";
  }

  // Generic `File <path>` / `File: <path>` or anchored raw filesystem paths (POSIX / relative / Windows)
  if (
    /^(?:file|fs|filesystem)$/i.test(stripped) ||
    /^file(?:\s*[:：]|\s+)\S+/i.test(stripped) ||
    /^(?:\/|\.{1,2}\/|[a-zA-Z]:\\)\S+$/.test(stripped) ||
    /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?$/.test(stripped)
  ) {
    return "File";
  }

  if (/^codemode$/i.test(stripped)) {
    return "MCP:codemode";
  }

  if (/^(?:grep|glob|find|search|list)\s+\S+/i.test(stripped)) {
    return "Search";
  }

  if (singleLine.length <= 48) return singleLine;
  return `${singleLine.slice(0, 47).trimEnd()}…`;
}

export function classifyObservatoryToolCategory(normalizedName: string): string {
  if (normalizedName === "Shell") return "Shell";
  if (normalizedName === "Subagent") return "Subagent";
  if (normalizedName === "Plan") return "Plan";
  if (normalizedName === "File" || normalizedName === "Read File" || normalizedName === "Edit File") {
    return "File";
  }
  if (normalizedName === "Search") return "Search";
  if (normalizedName.startsWith("MCP:")) return "MCP";
  return "Other";
}

function resolvePositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.trunc(value);
  }
  return fallback;
}

/**
 * Resolves context-window-aware step-count rollover thresholds so long-context models
 * (>= 500k tokens, e.g. 1M Gemini windows) are not prematurely rolled over while their
 * single-step context occupancy is still low and prompt cache hit rate is high.
 */
export function resolveRolloverStepThresholds(
  effectiveWindowTokens: number,
  overrides?: RolloverStepLimits,
): { softWarnSteps: number; hardRolloverSteps: number } {
  const longWindowThreshold = resolvePositiveInt(
    overrides?.longContextWindowThresholdTokens,
    LONG_CONTEXT_WINDOW_THRESHOLD_TOKENS,
  );
  if (effectiveWindowTokens >= longWindowThreshold) {
    const hardRolloverSteps = resolvePositiveInt(
      overrides?.longContextHardRolloverSteps,
      DEFAULT_LONG_CONTEXT_ROLLOVER_HARD_STEPS,
    );
    const softWarnSteps = Math.min(
      hardRolloverSteps,
      resolvePositiveInt(
        overrides?.longContextSoftWarnSteps,
        DEFAULT_LONG_CONTEXT_ROLLOVER_SOFT_WARN_STEPS,
      ),
    );
    return { softWarnSteps, hardRolloverSteps };
  }
  const hardRolloverSteps = resolvePositiveInt(
    overrides?.standardHardRolloverSteps,
    DEFAULT_STANDARD_ROLLOVER_HARD_STEPS,
  );
  const softWarnSteps = Math.min(
    hardRolloverSteps,
    resolvePositiveInt(
      overrides?.standardSoftWarnSteps,
      DEFAULT_STANDARD_ROLLOVER_SOFT_WARN_STEPS,
    ),
  );
  return { softWarnSteps, hardRolloverSteps };
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function escapeSqlLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function sanitizeSearchQuery(raw: string): string {
  return raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
}

export function computePercentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0]!;
  const idx = Math.ceil(p * sortedAsc.length) - 1;
  return sortedAsc[Math.max(0, Math.min(sortedAsc.length - 1, idx))]!;
}

export function buildBoundaryAwareSnippet(content: string, tokens: string[], radius = 64): string {
  const compact = content.replace(/\s+/g, " ").trim();
  if (!compact) return "";

  const cleanTokens = [...new Set(tokens.map((t) => t.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  const isAsciiWord = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9_-]/.test(ch));
  const isCjk = (ch: string | undefined): boolean =>
    Boolean(ch && /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch));
  const isBoundary = (ch: string | undefined): boolean =>
    Boolean(ch && /[\s，。！？；：、,.!?;:()（）【】[\]《》「」『』—/|]/.test(ch));

  const lowerCompact = compact.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const tok of cleanTokens) {
    const idx = lowerCompact.indexOf(tok.toLowerCase());
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = tok.length;
    }
  }

  let start: number;
  let end: number;
  if (bestIdx < 0) {
    start = 0;
    end = Math.min(compact.length, radius * 2);
    if (end < compact.length && isAsciiWord(compact[end - 1]) && isAsciiWord(compact[end])) {
      const limit = Math.min(compact.length, end + 32);
      while (end < limit && isAsciiWord(compact[end])) end += 1;
    }
  } else {
    start = Math.max(0, bestIdx - radius);
    end = Math.min(compact.length, bestIdx + bestLen + radius);

    // Expand start left so we NEVER slice inside an ASCII word/identifier
    if (start > 0 && isAsciiWord(compact[start - 1]) && isAsciiWord(compact[start])) {
      const floor = Math.max(0, start - 32);
      while (start > floor && isAsciiWord(compact[start - 1])) start -= 1;
    } else if (start > 0 && isCjk(compact[start])) {
      // For CJK text, snap outward (up to 16 chars left) to a natural punctuation/whitespace boundary
      const floor = Math.max(0, start - 16);
      let found = -1;
      for (let i = start - 1; i >= floor; i -= 1) {
        if (isBoundary(compact[i])) {
          found = i + 1;
          break;
        }
      }
      if (found >= 0) {
        start = found;
      }
    }

    // Expand end right so we NEVER slice inside an ASCII word/identifier
    if (end < compact.length && isAsciiWord(compact[end - 1]) && isAsciiWord(compact[end])) {
      const ceil = Math.min(compact.length, end + 32);
      while (end < ceil && isAsciiWord(compact[end])) end += 1;
    } else if (end < compact.length && isCjk(compact[end - 1])) {
      // For CJK text, expand up to 16 chars right to reach natural punctuation/whitespace
      const ceil = Math.min(compact.length, end + 16);
      for (let i = end; i < ceil; i += 1) {
        if (isBoundary(compact[i])) {
          end = compact[i] === " " ? i : i + 1;
          break;
        }
      }
    }
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < compact.length ? "…" : "";
  let slice = compact.slice(start, end).trim();

  if (cleanTokens.length > 0 && bestIdx >= 0) {
    const escaped = cleanTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const highlightRe = new RegExp(escaped.join("|"), "gi");
    slice = slice.replace(highlightRe, (m) => `<mark>${m}</mark>`);
  }

  return `${prefix}${slice}${suffix}`;
}

export function resolveEffectiveContextWindowTokens(sess: SessionRecord): number {
  if (sess.contextWindowTokens > 0) return sess.contextWindowTokens;
  return resolveDefaultContextWindowTokens(sess.provider, sess.model);
}

/**
 * Resolves the effective context window for `(nodeId, provider, model)` by checking
 * dynamic `node.capabilities.providerModels[provider]` metadata first (exact ID match,
 * or unique bare suffix match for `<provider>/<modelId>`) before falling back to the
 * static `resolveDefaultContextWindowTokens(provider, model)` heuristics.
 */
export function resolveNodeModelContextWindowTokens(
  coreDb: CoreDatabase,
  nodeId: string | null | undefined,
  provider: string,
  model: string,
): number {
  const trimmedNodeId = typeof nodeId === "string" ? nodeId.trim() : "";
  const trimmedProvider = provider.trim();
  const trimmedModel = model.trim();
  if (trimmedNodeId && trimmedProvider && trimmedModel) {
    try {
      const row = coreDb.db
        .prepare("SELECT capabilities FROM nodes WHERE id = ?")
        .get(trimmedNodeId) as { capabilities?: string } | undefined;
      if (row?.capabilities) {
        const caps = JSON.parse(row.capabilities) as {
          providerModels?: Record<
            string,
            Array<{ id?: string; contextWindowTokens?: number }>
          >;
        };
        const models = caps?.providerModels?.[trimmedProvider];
        if (Array.isArray(models) && models.length > 0) {
          const exact = models.find((m) => m?.id === trimmedModel);
          if (
            exact &&
            typeof exact.contextWindowTokens === "number" &&
            Number.isFinite(exact.contextWindowTokens) &&
            exact.contextWindowTokens > 0
          ) {
            return Math.trunc(exact.contextWindowTokens);
          }
          const suffixMatches = models.filter(
            (m) => typeof m?.id === "string" && m.id.endsWith(`/${trimmedModel}`),
          );
          if (suffixMatches.length === 1) {
            const cw = suffixMatches[0]!.contextWindowTokens;
            if (typeof cw === "number" && Number.isFinite(cw) && cw > 0) {
              return Math.trunc(cw);
            }
          }
        }
      }
    } catch {
      // Fail-safe fallback to static heuristics
    }
  }
  return resolveDefaultContextWindowTokens(provider, model);
}

const CANONICAL_EFFORT_ORDER: readonly EffortLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/**
 * Clamps an effort level against dynamic `node.capabilities.providerModels[provider]`
 * metadata stored in SQLite for `(nodeId, provider, model)`. Preserves the incoming
 * effort untouched when the model has `supportsEffort: false` (`supportedEfforts: []`)
 * or when no model-level effort choices are known in SQLite.
 */
export function clampNodeModelEffort(
  coreDb: CoreDatabase,
  nodeId: string | null | undefined,
  provider: string,
  model: string,
  effort: EffortLevel,
): EffortLevel {
  const trimmedNodeId = typeof nodeId === "string" ? nodeId.trim() : "";
  const trimmedProvider = provider.trim() === "claude-code-acp" ? "claude-acp" : provider.trim();
  const trimmedModel = model.trim();
  if (!trimmedNodeId || !trimmedProvider || !trimmedModel) return effort;

  try {
    const row = coreDb.db
      .prepare("SELECT capabilities FROM nodes WHERE id = ?")
      .get(trimmedNodeId) as { capabilities?: string } | undefined;
    if (!row?.capabilities) return effort;
    const caps = JSON.parse(row.capabilities) as {
      providerModels?: Record<
        string,
        Array<{ id?: string; supportedEfforts?: string[]; supportsEffort?: boolean }>
      >;
    };
    const models =
      caps?.providerModels?.[trimmedProvider] ??
      (trimmedProvider === "claude-acp" ? caps?.providerModels?.["claude-code-acp"] : undefined);
    if (!Array.isArray(models) || models.length === 0) return effort;

    const exact = models.find((m) => m?.id === trimmedModel);
    const suffixMatches = exact
      ? []
      : models.filter((m) => typeof m?.id === "string" && m.id.endsWith(`/${trimmedModel}`));
    const matched = exact ?? (suffixMatches.length === 1 ? suffixMatches[0] : undefined);
    if (!matched) return effort;

    if (
      matched.supportsEffort === false ||
      (Array.isArray(matched.supportedEfforts) && matched.supportedEfforts.length === 0)
    ) {
      return effort;
    }
    if (!Array.isArray(matched.supportedEfforts) || matched.supportedEfforts.length === 0) {
      return effort;
    }
    const allowedSet = new Set<EffortLevel>();
    for (const raw of matched.supportedEfforts) {
      const lower = String(raw ?? "").trim().toLowerCase();
      const mapped = lower === "none" ? "off" : lower;
      const parsed = EffortLevelSchema.safeParse(mapped);
      if (parsed.success) allowedSet.add(parsed.data);
    }
    const allowed = CANONICAL_EFFORT_ORDER.filter((lvl) => allowedSet.has(lvl));
    if (allowed.length === 0) return effort;
    return reconcileEffortAgainstChoices(effort, allowed);
  } catch {
    return effort;
  }
}

export interface CostCoverageAccumulator {
  pricedTokens: number;
  unpricedUncachedInput: number;
  unpricedCachedInput: number;
  unpricedOutput: number;
  knownCostUsd: number;
  hasKnownCost: boolean;
  unpricedModels: Set<string>;
}

export function createCostCoverageAccumulator(): CostCoverageAccumulator {
  return {
    pricedTokens: 0,
    unpricedUncachedInput: 0,
    unpricedCachedInput: 0,
    unpricedOutput: 0,
    knownCostUsd: 0,
    hasKnownCost: false,
    unpricedModels: new Set<string>(),
  };
}

export function addCostCoverageSlice(
  acc: CostCoverageAccumulator,
  slice: {
    uncachedInput: number;
    cachedInput: number;
    output: number;
    costUsd: number | null;
    model?: string | null;
  },
): void {
  const uncached = Math.max(0, Math.trunc(Number.isFinite(slice.uncachedInput) ? slice.uncachedInput : 0));
  const cached = Math.max(0, Math.trunc(Number.isFinite(slice.cachedInput) ? slice.cachedInput : 0));
  const output = Math.max(0, Math.trunc(Number.isFinite(slice.output) ? slice.output : 0));
  const totalSliceTokens = uncached + cached + output;
  const validCost =
    typeof slice.costUsd === "number" && Number.isFinite(slice.costUsd) && slice.costUsd >= 0
      ? slice.costUsd
      : null;

  if (totalSliceTokens === 0) {
    if (validCost !== null && validCost > 0) {
      acc.knownCostUsd += validCost;
      acc.hasKnownCost = true;
    }
    return;
  }

  if (validCost !== null) {
    acc.pricedTokens += totalSliceTokens;
    acc.knownCostUsd += validCost;
    acc.hasKnownCost = true;
  } else {
    acc.unpricedUncachedInput += uncached;
    acc.unpricedCachedInput += cached;
    acc.unpricedOutput += output;
    const trimmedModel = typeof slice.model === "string" ? slice.model.trim() : "";
    if (trimmedModel.length > 0) {
      acc.unpricedModels.add(trimmedModel);
    }
  }
}

export function finalizeCostCoverage(acc: CostCoverageAccumulator): {
  estimatedCostUsd: number | null;
  knownCostUsd: number | null;
  costCoverageRatio: number;
  unpricedTokens: ObservatoryUnpricedTokens;
  unpricedModels: string[];
} {
  const unpricedTotal =
    acc.unpricedUncachedInput + acc.unpricedCachedInput + acc.unpricedOutput;
  const totalTokens = acc.pricedTokens + unpricedTotal;
  const unpricedTokens: ObservatoryUnpricedTokens = {
    uncachedInput: acc.unpricedUncachedInput,
    cachedInput: acc.unpricedCachedInput,
    output: acc.unpricedOutput,
  };
  const unpricedModels = [...acc.unpricedModels].sort().slice(0, 20);

  if (totalTokens === 0) {
    const zeroCost = acc.hasKnownCost ? roundUsd(acc.knownCostUsd) : 0;
    return {
      estimatedCostUsd: zeroCost,
      knownCostUsd: zeroCost,
      costCoverageRatio: 1,
      unpricedTokens,
      unpricedModels,
    };
  }

  if (unpricedTotal === 0) {
    const exactCost = roundUsd(acc.knownCostUsd);
    return {
      estimatedCostUsd: exactCost,
      knownCostUsd: exactCost,
      costCoverageRatio: 1,
      unpricedTokens,
      unpricedModels,
    };
  }

  if (acc.pricedTokens === 0) {
    return {
      estimatedCostUsd: null,
      knownCostUsd: null,
      costCoverageRatio: 0,
      unpricedTokens,
      unpricedModels,
    };
  }

  const rawRatio = acc.pricedTokens / totalTokens;
  const costCoverageRatio = Math.min(0.9999, Number(rawRatio.toFixed(4)));
  return {
    estimatedCostUsd: null,
    knownCostUsd: roundUsd(acc.knownCostUsd),
    costCoverageRatio,
    unpricedTokens,
    unpricedModels,
  };
}
