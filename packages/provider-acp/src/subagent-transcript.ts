import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  SubagentMessageEvent,
  SubagentThoughtEvent,
  SubagentUsageMetrics,
} from "@nous/protocol";

export const SUBAGENT_TRANSCRIPT_MAX_THOUGHT_CHARS = 8_000;
export const SUBAGENT_TRANSCRIPT_MAX_MESSAGE_CHARS = 24_000;
export const SUBAGENT_TRANSCRIPT_MAX_FINAL_REPORT_CHARS = 32_000;
export const SUBAGENT_TRANSCRIPT_MAX_SUMMARY_PREVIEW_CHARS = 400;
export const SUBAGENT_TRANSCRIPT_MAX_THINKING_PREVIEW_CHARS = 400;

const MAX_BYTES_PER_POLL = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES_READ = 32 * 1024 * 1024;
const MAX_LINES_PER_POLL = 2_000;
const INITIAL_PROMPT_READ_BYTES = 16 * 1024;

const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SUBAGENT_SLUG_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export interface AgyLaunchConfigLike {
  id?: string;
  command?: string;
  args?: readonly string[];
}

function readCliFlagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === flag && i + 1 < args.length) {
      const next = (args[i + 1] ?? "").trim();
      if (next) return next;
    } else if (a.startsWith(`${flag}=`)) {
      const val = a.slice(flag.length + 1).trim();
      if (val) return val;
    }
  }
  return undefined;
}

function isAgyLaunchConfig(config: AgyLaunchConfigLike): boolean {
  const idLower = (config.id ?? "").trim().toLowerCase();
  if (idLower === "agy-acp") return true;
  const args = config.args ?? [];
  const cmdBase = basename(config.command ?? "").toLowerCase();
  if (/^agy(?:\.exe|\.cmd)?$/i.test(cmdBase) && args.some((a) => a === "acp")) {
    return true;
  }
  if (
    args.some(
      (a) =>
        a === "--gemini-dir" ||
        a.startsWith("--gemini-dir=") ||
        a === "--app-data-dir" ||
        a.startsWith("--app-data-dir="),
    )
  ) {
    return true;
  }
  return false;
}

export function resolveAgyBrainDir(config: AgyLaunchConfigLike): string | undefined {
  if (!isAgyLaunchConfig(config)) return undefined;
  const args = config.args ?? [];
  const geminiDirRaw = readCliFlagValue(args, "--gemini-dir");
  const appDataDirRaw = readCliFlagValue(args, "--app-data-dir");
  const geminiDir = geminiDirRaw ? resolve(geminiDirRaw) : resolve(homedir(), ".gemini");
  const appDataDir = appDataDirRaw || "antigravity-cli";
  const appDataRoot = isAbsolute(appDataDir) ? resolve(appDataDir) : resolve(geminiDir, appDataDir);
  return resolve(appDataRoot, "brain");
}

function validateSafeAgySessionId(sessionId: string): string | undefined {
  if (typeof sessionId !== "string") return undefined;
  const cleanId = sessionId.trim();
  if (
    !cleanId ||
    cleanId.includes("/") ||
    cleanId.includes("\\") ||
    cleanId.includes("..") ||
    cleanId.includes("\0") ||
    (!SAFE_UUID_RE.test(cleanId) && !SAFE_SESSION_ID_RE.test(cleanId))
  ) {
    return undefined;
  }
  return cleanId;
}

/**
 * Deterministically derives an AGY session's local `.system_generated/tasks` directory
 * (`<appDataRoot>/brain/<sessionId>/.system_generated/tasks`) using the same root resolution as
 * `deriveAgySubagentLogUri`. Returns `undefined` for non-AGY launch configs or invalid/traversal
 * `sessionId` values.
 */
export function deriveAgySessionTasksDir(
  config: AgyLaunchConfigLike,
  sessionId: string,
): string | undefined {
  const brainDir = resolveAgyBrainDir(config);
  if (!brainDir) return undefined;
  const cleanId = validateSafeAgySessionId(sessionId);
  if (!cleanId) return undefined;

  const tasksDir = resolve(brainDir, cleanId, ".system_generated", "tasks");
  const rel = relative(brainDir, tasksDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }

  return tasksDir;
}

/**
 * Deterministically derives an AGY session's local `.system_generated/swarm` directory
 * (`<appDataRoot>/brain/<sessionId>/.system_generated/swarm`) using strict path-traversal
 * containment under `resolveAgyBrainDir(config)`. Returns `undefined` for non-AGY launch
 * configs or invalid/traversal `sessionId` values.
 */
export function deriveAgySessionSwarmDir(
  config: AgyLaunchConfigLike,
  sessionId: string,
): string | undefined {
  const brainDir = resolveAgyBrainDir(config);
  if (!brainDir) return undefined;
  const cleanId = validateSafeAgySessionId(sessionId);
  if (!cleanId) return undefined;

  const swarmDir = resolve(brainDir, cleanId, ".system_generated", "swarm");
  const rel = relative(brainDir, swarmDir);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }

  return swarmDir;
}

/**
 * Deterministically derives an AGY session's local `transcript.jsonl` `file://` URI
 * (`<appDataRoot>/brain/<sessionId>/.system_generated/logs/transcript.jsonl`) with strict
 * path-traversal containment under `resolveAgyBrainDir(config)`.
 * Supports both UUID and generic safe session IDs so parent turns can incrementally discover
 * async `invoke_subagent` spawns when `agy acp` omits `rawOutput` (`output: "{}"`) on the wire.
 */
export function deriveAgySessionTranscriptUri(
  config: AgyLaunchConfigLike,
  sessionId: string,
): string | undefined {
  const brainDir = resolveAgyBrainDir(config);
  if (!brainDir) return undefined;
  const cleanId = validateSafeAgySessionId(sessionId);
  if (!cleanId) return undefined;

  const transcriptPath = resolve(brainDir, cleanId, ".system_generated", "logs", "transcript.jsonl");
  const rel = relative(brainDir, transcriptPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }

  return pathToFileURL(transcriptPath).href;
}

/**
 * Deterministically derives an AGY subagent's local `transcript.jsonl` `file://` URI from
 * the launcher's `--gemini-dir` and `--app-data-dir` arguments when `agy acp` omits
 * `logAbsoluteUri` on the ACP wire (`invoke_subagent` returning `output: "{}"`).
 * Strictly validates `subagentId` against path traversal and only applies to AGY configs.
 */
export function deriveAgySubagentLogUri(
  config: AgyLaunchConfigLike,
  subagentId: string,
): string | undefined {
  const brainDir = resolveAgyBrainDir(config);
  if (!brainDir) return undefined;
  const cleanId = subagentId.trim();
  if (
    !cleanId ||
    cleanId.includes("/") ||
    cleanId.includes("\\") ||
    cleanId.includes("..") ||
    cleanId.includes("\0") ||
    (!SAFE_UUID_RE.test(cleanId) && !SAFE_SUBAGENT_SLUG_RE.test(cleanId))
  ) {
    return undefined;
  }

  const transcriptPath = resolve(brainDir, cleanId, ".system_generated", "logs", "transcript.jsonl");

  const rel = relative(brainDir, transcriptPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }

  return pathToFileURL(transcriptPath).href;
}

/**
 * Reads the bounded first ~16KB of a subagent JSONL transcript to extract the initial
 * prompt dispatched in line 1 (`type === "SYSTEM_MESSAGE"`), enabling exact prompt-matched
 * Role/parentCallId correlation when concurrent `invoke_subagent` calls omit `conversationId`.
 */
export function readSubagentInitialPromptFromTranscript(
  logAbsoluteUri: string,
): string | undefined {
  const resolved = resolveSubagentTranscriptPath(logAbsoluteUri);
  if (!resolved) return undefined;

  const candidates =
    resolved.preferredPath !== resolved.basePath
      ? [resolved.preferredPath, resolved.basePath]
      : [resolved.basePath];

  for (const filePath of candidates) {
    let rawChunk = "";
    let fd: number | null = null;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size <= 0) continue;
      const toRead = Math.min(st.size, INITIAL_PROMPT_READ_BYTES);
      fd = openSync(filePath, "r");
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, 0);
      if (bytesRead <= 0) continue;
      rawChunk = buf.toString("utf8", 0, bytesRead);
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }

    const lines = rawChunk.split(/\r?\n/);
    for (let i = 0; i < Math.min(lines.length, 5); i++) {
      const line = (lines[i] ?? "").trim();
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        entry = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const entryType = typeof entry.type === "string" ? entry.type.trim().toUpperCase() : "";
      if (entryType !== "SYSTEM_MESSAGE") continue;
      const rawText = extractTextField(entry.content ?? entry.text ?? entry.message);
      if (!rawText) continue;

      // Extract prompt after `content=` inside `<SYSTEM_MESSAGE>\n[Message] ... content=<Prompt>\n</SYSTEM_MESSAGE>`
      const contentMatch = /\bcontent=/i.exec(rawText);
      let extracted = contentMatch
        ? rawText.slice(contentMatch.index + contentMatch[0].length)
        : rawText.replace(/^\s*<SYSTEM_MESSAGE>\s*/i, "");
      extracted = extracted.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
      if (extracted.length > 0) {
        return extracted;
      }
    }
  }
  return undefined;
}

/**
 * Unwraps a double-encoded JSON string value (e.g. `"\"# Report\\nLine 2\""` -> `"# Report\nLine 2"`),
 * returning the original string unchanged when not double-encoded or when JSON parsing fails.
 */
export function unwrapJsonQuotedString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // Not a valid JSON-encoded string; keep original text intact
    }
  }
  return raw;
}

/**
 * Strictly validates a local `file://` URI pointing to a `.jsonl` transcript file.
 * Returns `{ basePath, preferredPath }` where `preferredPath` prefers a sibling
 * `transcript_full.jsonl` when `basePath` is `transcript.jsonl` and the sibling exists.
 * Returns `null` for non-`file://`, relative, non-`.jsonl`, or malformed URIs.
 */
export function resolveSubagentTranscriptPath(
  logAbsoluteUri: string,
): { basePath: string; preferredPath: string } | null {
  const trimmed = logAbsoluteUri.trim();
  if (!trimmed || !/^file:\/\//i.test(trimmed) || trimmed.includes("\0")) {
    return null;
  }
  let basePath: string;
  try {
    basePath = fileURLToPath(trimmed);
  } catch {
    return null;
  }
  if (!basePath || basePath.includes("\0") || !isAbsolute(basePath)) {
    return null;
  }
  if (!/\.jsonl$/i.test(basePath)) {
    return null;
  }
  const baseName = basename(basePath).toLowerCase();
  if (baseName === "transcript.jsonl") {
    const fullCandidate = join(dirname(basePath), "transcript_full.jsonl");
    try {
      if (existsSync(fullCandidate)) {
        return { basePath, preferredPath: fullCandidate };
      }
    } catch {
      // ignore fs error and fall back to basePath
    }
  }
  return { basePath, preferredPath: basePath };
}

function parseNonNegativeInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
    return Math.trunc(val);
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
  }
  return undefined;
}

function parseTranscriptTimestampMs(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    // Handle epoch seconds vs epoch milliseconds
    return val < 10_000_000_000 ? Math.trunc(val * 1000) : Math.trunc(val);
  }
  if (typeof val === "string" && val.trim()) {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 10_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  return undefined;
}

function extractTextField(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        parts.push(item.trim());
      } else if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) {
          parts.push(rec.text.trim());
        }
      }
    }
    const joined = parts.join("\n").trim();
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw.trim()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isSendMessageToolCallName(name: string): boolean {
  const clean = name.trim().toLowerCase();
  return (
    clean === "send_message" ||
    clean.endsWith(":send_message") ||
    clean.endsWith("/send_message") ||
    clean.endsWith("__send_message")
  );
}

export interface SubagentTranscriptPollResult {
  events: Array<SubagentThoughtEvent | SubagentMessageEvent>;
  model?: string;
  usage?: SubagentUsageMetrics;
  thinkingPreview?: string;
  latestProse?: string;
  finalReport?: string;
  summaryPreview?: string;
  reportCompletedAt?: number;
  metadataChanged: boolean;
}

/**
 * Safe, local-only incremental JSONL transcript reader for a single subagent's `logAbsoluteUri`.
 * - Strictly validates `file://` `.jsonl` paths and prefers sibling `transcript_full.jsonl` when available.
 * - Tracks incremental byte offsets and leaves incomplete trailing lines unread until newline arrival
 *   (or final flush).
 * - Deduplicates `thinking`, `content`, `send_message`, and token usage strictly by `step_index` so
 *   switching from `transcript.jsonl` to `transcript_full.jsonl` or re-polling never double-counts.
 */
export class SubagentTranscriptReader {
  public readonly subagentId: string;
  public readonly logAbsoluteUri: string;

  private activePath: string | null = null;
  private byteOffset = 0;
  private totalBytesRead = 0;
  private syntheticStepCounter = 0;

  private readonly countedUsageSteps = new Set<string>();
  private readonly emittedThoughtSteps = new Set<string>();
  private readonly emittedMessageSteps = new Set<string>();
  private readonly emittedReportSteps = new Set<string>();

  private cumulativeInputTokens = 0;
  private cumulativeCachedTokens = 0;
  private cumulativeOutputTokens = 0;
  private hasUsage = false;

  private model?: string;
  private thinkingPreview?: string;
  private latestProse?: string;
  private finalReport?: string;
  private summaryPreview?: string;
  private sawParentReport = false;
  private completedWithoutSendMessage = false;
  private completedAtCandidate?: number;
  private reportCompletedAt?: number;

  constructor(subagentId: string, logAbsoluteUri: string) {
    this.subagentId = subagentId;
    this.logAbsoluteUri = logAbsoluteUri;
  }

  public getCurrentUsage(): SubagentUsageMetrics | undefined {
    if (!this.hasUsage) return undefined;
    return {
      inputTokens: this.cumulativeInputTokens,
      cachedTokens: this.cumulativeCachedTokens,
      outputTokens: this.cumulativeOutputTokens,
    };
  }

  public getLatestProse(): string | undefined {
    return this.latestProse;
  }

  public poll(opts?: {
    peerSubagentIds?: ReadonlySet<string>;
    flushFinal?: boolean;
  }): SubagentTranscriptPollResult {
    const resolved = resolveSubagentTranscriptPath(this.logAbsoluteUri);
    if (!resolved) {
      return { events: [], metadataChanged: false };
    }

    const targetPath = resolved.preferredPath;
    if (this.activePath !== targetPath) {
      // Upgraded from transcript.jsonl -> transcript_full.jsonl (or first poll):
      // restart byte offset at 0; step_index dedup sets guarantee zero duplicates or double-counting.
      this.activePath = targetPath;
      this.byteOffset = 0;
    }

    let fileSize: number;
    try {
      const st = statSync(targetPath);
      if (!st.isFile()) {
        return { events: [], metadataChanged: false };
      }
      fileSize = st.size;
    } catch {
      return { events: [], metadataChanged: false };
    }

    if (fileSize < this.byteOffset) {
      // File was truncated or rewritten
      this.byteOffset = 0;
    }

    const remainingFileBytes = fileSize - this.byteOffset;
    if (remainingFileBytes <= 0 || this.totalBytesRead >= MAX_TOTAL_BYTES_READ) {
      const settled =
        this.sawParentReport || (Boolean(opts?.flushFinal) && this.completedWithoutSendMessage);
      const settledAt = this.sawParentReport
        ? (this.reportCompletedAt ?? Date.now())
        : settled
          ? (this.completedAtCandidate ?? Date.now())
          : undefined;
      return {
        events: [],
        ...(this.model ? { model: this.model } : {}),
        ...(this.hasUsage ? { usage: this.getCurrentUsage() } : {}),
        ...(this.thinkingPreview ? { thinkingPreview: this.thinkingPreview } : {}),
        ...(this.latestProse ? { latestProse: this.latestProse } : {}),
        ...(this.finalReport ? { finalReport: this.finalReport } : {}),
        ...(this.summaryPreview ? { summaryPreview: this.summaryPreview } : {}),
        ...(settledAt !== undefined ? { reportCompletedAt: settledAt } : {}),
        metadataChanged: false,
      };
    }

    const bytesToRead = Math.min(
      remainingFileBytes,
      MAX_BYTES_PER_POLL,
      MAX_TOTAL_BYTES_READ - this.totalBytesRead,
    );
    if (bytesToRead <= 0) {
      return { events: [], metadataChanged: false };
    }

    let rawChunk = "";
    let fd: number | null = null;
    try {
      fd = openSync(targetPath, "r");
      const buf = Buffer.allocUnsafe(bytesToRead);
      const actuallyRead = readSync(fd, buf, 0, bytesToRead, this.byteOffset);
      if (actuallyRead <= 0) {
        return { events: [], metadataChanged: false };
      }
      rawChunk = buf.toString("utf8", 0, actuallyRead);
    } catch {
      return { events: [], metadataChanged: false };
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }

    const lastNewlineIdx = rawChunk.lastIndexOf("\n");
    let completeSlice = "";
    let advanceBytes = 0;

    if (lastNewlineIdx >= 0) {
      completeSlice = rawChunk.slice(0, lastNewlineIdx + 1);
      advanceBytes = Buffer.byteLength(completeSlice, "utf8");
      if (opts?.flushFinal && lastNewlineIdx + 1 < rawChunk.length) {
        const trailing = rawChunk.slice(lastNewlineIdx + 1).trim();
        if (trailing) {
          try {
            JSON.parse(trailing);
            completeSlice = rawChunk;
            advanceBytes = Buffer.byteLength(rawChunk, "utf8");
          } catch {
            // Leave incomplete trailing line unconsumed
          }
        }
      }
    } else if (opts?.flushFinal && rawChunk.trim()) {
      try {
        JSON.parse(rawChunk.trim());
        completeSlice = rawChunk;
        advanceBytes = Buffer.byteLength(rawChunk, "utf8");
      } catch {
        return { events: [], metadataChanged: false };
      }
    } else {
      // Partial line still being written
      return { events: [], metadataChanged: false };
    }

    const events: Array<SubagentThoughtEvent | SubagentMessageEvent> = [];
    let metadataChanged = false;
    let processedLines = 0;
    let cursor = 0;
    let consumedChars = 0;

    while (cursor < completeSlice.length) {
      const nlIdx = completeSlice.indexOf("\n", cursor);
      const lineEnd = nlIdx >= 0 ? nlIdx + 1 : completeSlice.length;
      const rawLine = completeSlice.slice(cursor, lineEnd);
      const trimmedLine = rawLine.trim();

      if (!trimmedLine) {
        cursor = lineEnd;
        consumedChars = lineEnd;
        continue;
      }

      if (processedLines >= MAX_LINES_PER_POLL) {
        break;
      }

      cursor = lineEnd;
      consumedChars = lineEnd;
      processedLines += 1;

      let entry: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmedLine) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        entry = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const entryType = typeof entry.type === "string" ? entry.type.trim().toUpperCase() : "";
      const entrySource = typeof entry.source === "string" ? entry.source.trim().toUpperCase() : "";
      const stepIdx = parseNonNegativeInt(entry.step_index ?? entry.stepIndex);
      const stepKey =
        stepIdx !== undefined
          ? `step:${stepIdx}`
          : `line:${this.syntheticStepCounter++}`;
      const createdAt = parseTranscriptTimestampMs(
        entry.created_at ?? entry.createdAt ?? entry.timestamp,
      );

      if (entryType === "GENERIC") {
        if (this.sawParentReport && createdAt !== undefined) {
          if (this.reportCompletedAt === undefined || createdAt >= this.reportCompletedAt) {
            this.reportCompletedAt = createdAt;
            metadataChanged = true;
          }
        }
        continue;
      }

      if (entryType !== "PLANNER_RESPONSE" || (entrySource && entrySource !== "MODEL")) {
        continue;
      }

      // 1. Model extraction
      const rawModel = typeof entry.model === "string" ? entry.model.trim() : "";
      if (rawModel && rawModel !== this.model) {
        this.model = rawModel.slice(0, 128);
        metadataChanged = true;
      }

      // 2. Token usage accumulation (deduped strictly by stepKey)
      if (!this.countedUsageSteps.has(stepKey)) {
        const usageObj =
          entry.usage && typeof entry.usage === "object" && !Array.isArray(entry.usage)
            ? (entry.usage as Record<string, unknown>)
            : null;
        const inTok = parseNonNegativeInt(
          entry.input_tokens ?? entry.inputTokens ?? usageObj?.input_tokens ?? usageObj?.inputTokens,
        );
        const cacheTok = parseNonNegativeInt(
          entry.cache_read_tokens ??
            entry.cacheReadTokens ??
            entry.cached_tokens ??
            entry.cachedTokens ??
            usageObj?.cache_read_tokens ??
            usageObj?.cacheReadTokens ??
            usageObj?.cached_tokens ??
            usageObj?.cachedTokens,
        );
        const outTok = parseNonNegativeInt(
          entry.output_tokens ??
            entry.outputTokens ??
            usageObj?.output_tokens ??
            usageObj?.outputTokens,
        );
        if (inTok !== undefined || cacheTok !== undefined || outTok !== undefined) {
          this.countedUsageSteps.add(stepKey);
          this.cumulativeInputTokens += inTok ?? 0;
          this.cumulativeCachedTokens += cacheTok ?? 0;
          this.cumulativeOutputTokens += outTok ?? 0;
          this.hasUsage = true;
          metadataChanged = true;
        }
      }

      // 3. Thinking block -> subagent_thought
      const thinkingText = extractTextField(entry.thinking);
      if (thinkingText && !this.emittedThoughtSteps.has(stepKey)) {
        this.emittedThoughtSteps.add(stepKey);
        const capped = thinkingText.slice(0, SUBAGENT_TRANSCRIPT_MAX_THOUGHT_CHARS);
        const preview = capped
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, SUBAGENT_TRANSCRIPT_MAX_THINKING_PREVIEW_CHARS);
        if (preview) {
          this.thinkingPreview = preview;
          metadataChanged = true;
        }
        events.push({
          type: "subagent_thought",
          subagentId: this.subagentId,
          text: capped,
          ...(stepIdx !== undefined ? { stepIndex: stepIdx } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
      }

      // 4. Assistant prose -> subagent_message
      const contentText = extractTextField(entry.content);
      const entryStatus = typeof entry.status === "string" ? entry.status.trim().toUpperCase() : "";
      if (contentText && !this.emittedMessageSteps.has(stepKey)) {
        this.emittedMessageSteps.add(stepKey);
        const capped = contentText.slice(0, SUBAGENT_TRANSCRIPT_MAX_MESSAGE_CHARS);
        this.latestProse = capped;
        metadataChanged = true;
        events.push({
          type: "subagent_message",
          subagentId: this.subagentId,
          text: capped,
          role: "assistant",
          ...(stepIdx !== undefined ? { stepIndex: stepIdx } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
        });
      }

      // 5. send_message targeting parent -> finalReport + summaryPreview + subagent_message(isFinalReport=true)
      const toolCalls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : Array.isArray(entry.toolCalls)
          ? entry.toolCalls
          : [];
      if (entryStatus === "DONE" && contentText && toolCalls.length === 0) {
        this.completedWithoutSendMessage = true;
        if (createdAt !== undefined) {
          this.completedAtCandidate = createdAt;
        }
        if (!this.finalReport) {
          this.finalReport = contentText.slice(0, SUBAGENT_TRANSCRIPT_MAX_FINAL_REPORT_CHARS);
          this.summaryPreview = contentText
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, SUBAGENT_TRANSCRIPT_MAX_SUMMARY_PREVIEW_CHARS);
          metadataChanged = true;
        }
      }
      for (const tc of toolCalls) {
        if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
        const tcRec = tc as Record<string, unknown>;
        const fnRec =
          tcRec.function && typeof tcRec.function === "object" && !Array.isArray(tcRec.function)
            ? (tcRec.function as Record<string, unknown>)
            : null;
        const tcName =
          typeof tcRec.name === "string"
            ? tcRec.name
            : typeof tcRec.tool_name === "string"
              ? tcRec.tool_name
              : typeof fnRec?.name === "string"
                ? fnRec.name
                : "";
        if (!tcName || !isSendMessageToolCallName(tcName)) continue;

        const args = parseToolCallArgs(
          tcRec.args ?? tcRec.arguments ?? tcRec.input ?? fnRec?.arguments,
        );
        if (!args) continue;

        const rawRecipient =
          typeof args.Recipient === "string"
            ? args.Recipient.trim()
            : typeof args.recipient === "string"
              ? args.recipient.trim()
              : typeof args.to === "string"
                ? args.to.trim()
                : "";
        const isPeerSubagent = Boolean(
          rawRecipient && opts?.peerSubagentIds && opts.peerSubagentIds.has(rawRecipient),
        );
        if (isPeerSubagent) continue;

        const rawMsg =
          typeof args.Message === "string"
            ? args.Message
            : typeof args.message === "string"
              ? args.message
              : typeof args.content === "string"
                ? args.content
                : typeof args.text === "string"
                  ? args.text
                  : "";
        const unwrapped = unwrapJsonQuotedString(rawMsg).trim();
        if (!unwrapped) continue;

        const finalReport = unwrapped.slice(0, SUBAGENT_TRANSCRIPT_MAX_FINAL_REPORT_CHARS);
        const summaryPreview = unwrapped
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, SUBAGENT_TRANSCRIPT_MAX_SUMMARY_PREVIEW_CHARS);

        this.finalReport = finalReport;
        this.summaryPreview = summaryPreview;
        this.sawParentReport = true;
        if (createdAt !== undefined) {
          this.reportCompletedAt = createdAt;
        }
        metadataChanged = true;

        if (!this.emittedReportSteps.has(stepKey)) {
          this.emittedReportSteps.add(stepKey);
          events.push({
            type: "subagent_message",
            subagentId: this.subagentId,
            text: finalReport,
            role: "assistant",
            isFinalReport: true,
            ...(stepIdx !== undefined ? { stepIndex: stepIdx } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
          });
        }
      }
    }

    const actualAdvanceBytes =
      consumedChars === completeSlice.length
        ? advanceBytes
        : Buffer.byteLength(completeSlice.slice(0, consumedChars), "utf8");
    this.byteOffset += actualAdvanceBytes;
    this.totalBytesRead += actualAdvanceBytes;

    const isSettledCompleted =
      this.sawParentReport || (Boolean(opts?.flushFinal) && this.completedWithoutSendMessage);
    const resolvedCompletedAt = this.sawParentReport
      ? (this.reportCompletedAt ?? Date.now())
      : isSettledCompleted
        ? (this.completedAtCandidate ?? Date.now())
        : undefined;

    return {
      events,
      ...(this.model ? { model: this.model } : {}),
      ...(this.hasUsage ? { usage: this.getCurrentUsage() } : {}),
      ...(this.thinkingPreview ? { thinkingPreview: this.thinkingPreview } : {}),
      ...(this.latestProse ? { latestProse: this.latestProse } : {}),
      ...(this.finalReport ? { finalReport: this.finalReport } : {}),
      ...(this.summaryPreview ? { summaryPreview: this.summaryPreview } : {}),
      ...(resolvedCompletedAt !== undefined ? { reportCompletedAt: resolvedCompletedAt } : {}),
      metadataChanged,
    };
  }
}

export interface AgyParentSubagentSpawnRecord {
  subagentId: string;
  logAbsoluteUri?: string;
  workspaceUris?: string[];
  createdAtMs?: number;
}

const AGY_CREATED_SUBAGENT_HEADER_RE = /Created\s+the\s+following\s+subagent\s*:\s*/i;
const SAFE_SPAWNED_SUBAGENT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function isSafeSpawnedSubagentId(raw: string): boolean {
  return (
    raw.length > 0 &&
    !raw.includes("/") &&
    !raw.includes("\\") &&
    !raw.includes("..") &&
    !raw.includes("\0") &&
    SAFE_SPAWNED_SUBAGENT_ID_RE.test(raw)
  );
}

/**
 * Extracts a spawned subagent descriptor from a single AGY parent transcript JSONL line
 * (e.g. a `GENERIC` step containing `Created the following subagent:\n{ "conversationId": ... }`).
 * Returns `null` for non-spawn entries or malformed/unsafe records.
 */
export function parseAgyParentSubagentSpawnLine(
  rawLine: string,
  parentSessionId?: string,
): AgyParentSubagentSpawnRecord | null {
  const trimmed = rawLine.trim();
  if (!trimmed || !/conversationId|conversation_id|Created\s+the\s+following\s+subagent/i.test(trimmed)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const entry = parsed as Record<string, unknown>;
  const contentText = extractTextField(entry.content ?? entry.text ?? entry.output ?? entry.message);
  if (!contentText) return null;

  const headerMatch = AGY_CREATED_SUBAGENT_HEADER_RE.exec(contentText);
  if (!headerMatch) return null;

  const afterHeader = contentText.slice(headerMatch.index + headerMatch[0].length);
  const jsonStart = afterHeader.indexOf("{");
  if (jsonStart < 0) return null;

  // Balance braces starting from the first `{` so trailing prose after the JSON block is ignored
  let depth = 0;
  let inString = false;
  let escaped = false;
  let jsonEnd = -1;
  for (let i = jsonStart; i < afterHeader.length; i++) {
    const ch = afterHeader[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }
  if (jsonEnd <= jsonStart) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(afterHeader.slice(jsonStart, jsonEnd));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const rec = payload as Record<string, unknown>;
  const rawSubId =
    typeof rec.conversationId === "string"
      ? rec.conversationId.trim()
      : typeof rec.conversation_id === "string"
        ? rec.conversation_id.trim()
        : typeof rec.subagentId === "string"
          ? rec.subagentId.trim()
          : "";
  if (!rawSubId || !isSafeSpawnedSubagentId(rawSubId)) return null;
  if (parentSessionId && rawSubId === parentSessionId.trim()) return null;

  const rawLogUri =
    typeof rec.logAbsoluteUri === "string"
      ? rec.logAbsoluteUri.trim()
      : typeof rec.log_absolute_uri === "string"
        ? rec.log_absolute_uri.trim()
        : "";
  const logAbsoluteUri =
    rawLogUri && resolveSubagentTranscriptPath(rawLogUri) ? rawLogUri : undefined;

  const rawWorkspaces = Array.isArray(rec.workspaceUris)
    ? rec.workspaceUris
    : Array.isArray(rec.workspace_uris)
      ? rec.workspace_uris
      : undefined;
  const workspaceUris = rawWorkspaces
    ? [
        ...new Set(
          rawWorkspaces
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim()),
        ),
      ]
    : undefined;

  const createdAtMs = parseTranscriptTimestampMs(entry.created_at ?? entry.createdAt ?? entry.timestamp);

  return {
    subagentId: rawSubId,
    ...(logAbsoluteUri ? { logAbsoluteUri } : {}),
    ...(workspaceUris && workspaceUris.length > 0 ? { workspaceUris } : {}),
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
  };
}

/**
 * Bounded incremental reader for an AGY parent session's `transcript_full.jsonl` /
 * `transcript.jsonl` that discovers newly spawned async `invoke_subagent` conversations
 * when `agy acp` strips `rawOutput` (`output: "{}"`) on the ACP wire.
 *
 * Initializes at the current end-of-file (`startAtEnd: true` by default) so multi-turn
 * resumed sessions never re-hydrate stale subagents from earlier turns.
 */
export class AgyParentSubagentSpawnReader {
  private readonly logAbsoluteUri: string;
  private readonly parentSessionId?: string;
  private activePath: string | null = null;
  private byteOffset = 0;
  private totalBytesRead = 0;
  private minCreatedAtMs?: number;
  private readonly seenSubagentIds = new Set<string>();

  constructor(
    logAbsoluteUri: string,
    opts?: { parentSessionId?: string; startAtEnd?: boolean },
  ) {
    this.logAbsoluteUri = logAbsoluteUri;
    this.parentSessionId = opts?.parentSessionId;
    if (opts?.startAtEnd !== false) {
      this.minCreatedAtMs = Date.now() - 5_000;
      const resolved = resolveSubagentTranscriptPath(logAbsoluteUri);
      if (resolved) {
        const candidate = this.pickExistingPath(resolved);
        if (candidate) {
          this.activePath = candidate;
          try {
            const st = statSync(candidate);
            if (st.isFile() && st.size > 0) {
              this.byteOffset = st.size;
            }
          } catch {
            // ignore stat errors on initialization
          }
        }
      }
    }
  }

  private pickExistingPath(resolved: { basePath: string; preferredPath: string }): string | null {
    if (resolved.preferredPath !== resolved.basePath) {
      try {
        if (statSync(resolved.preferredPath).isFile()) {
          return resolved.preferredPath;
        }
      } catch {
        // fall through to basePath
      }
    }
    try {
      if (statSync(resolved.basePath).isFile()) {
        return resolved.basePath;
      }
    } catch {
      // file does not exist yet
    }
    return null;
  }

  poll(): AgyParentSubagentSpawnRecord[] {
    if (this.totalBytesRead >= MAX_TOTAL_BYTES_READ) return [];
    const resolved = resolveSubagentTranscriptPath(this.logAbsoluteUri);
    if (!resolved) return [];

    const nextPath = this.pickExistingPath(resolved);
    if (!nextPath) return [];

    let st;
    try {
      st = statSync(nextPath);
      if (!st.isFile()) return [];
    } catch {
      return [];
    }

    if (this.activePath !== nextPath) {
      const switchedFromExisting = this.activePath !== null;
      this.activePath = nextPath;
      // When upgrading from transcript.jsonl -> newly created transcript_full.jsonl mid-turn,
      // start from 0 and rely on `minCreatedAtMs` + `seenSubagentIds` to skip prior turns.
      if (switchedFromExisting || this.byteOffset > st.size) {
        this.byteOffset = 0;
      }
    } else if (st.size < this.byteOffset) {
      // File truncated/rotated
      this.byteOffset = 0;
    }

    if (st.size <= this.byteOffset) return [];

    const remainingTotal = MAX_TOTAL_BYTES_READ - this.totalBytesRead;
    const toRead = Math.min(st.size - this.byteOffset, MAX_BYTES_PER_POLL, remainingTotal);
    if (toRead <= 0) return [];

    let rawChunk = "";
    let fd: number | null = null;
    try {
      fd = openSync(nextPath, "r");
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, this.byteOffset);
      if (bytesRead <= 0) return [];
      rawChunk = buf.toString("utf8", 0, bytesRead);
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }

    const lastNewlineIdx = rawChunk.lastIndexOf("\n");
    if (lastNewlineIdx < 0) return [];

    const completeSlice = rawChunk.slice(0, lastNewlineIdx + 1);
    const lines = completeSlice.split("\n");
    const discovered: AgyParentSubagentSpawnRecord[] = [];
    let processedLines = 0;
    let consumedChars = 0;

    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i]!;
      if (processedLines >= MAX_LINES_PER_POLL) break;
      consumedChars += line.length + 1;
      processedLines += 1;

      const record = parseAgyParentSubagentSpawnLine(line, this.parentSessionId);
      if (!record) continue;
      if (this.seenSubagentIds.has(record.subagentId)) continue;
      if (
        this.minCreatedAtMs !== undefined &&
        record.createdAtMs !== undefined &&
        record.createdAtMs < this.minCreatedAtMs
      ) {
        continue;
      }
      this.seenSubagentIds.add(record.subagentId);
      discovered.push(record);
    }

    const advanceBytes = Buffer.byteLength(completeSlice.slice(0, consumedChars), "utf8");
    this.byteOffset += advanceBytes;
    this.totalBytesRead += advanceBytes;

    return discovered;
  }
}
